import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';

const databaseUrl = process.env.REQUESTS_TEST_DATABASE_URL;

test('solicitações com PostgreSQL preservam escopo, custódia e histórico durante a sincronização', {
  skip: !databaseUrl && 'Configure REQUESTS_TEST_DATABASE_URL com um PostgreSQL isolado.',
}, async (t) => {
  const uri = new URL(databaseUrl!);
  assert.match(uri.pathname, /_test$/, 'Use um banco descartável com nome terminado em _test.');
  const db = new pg.Pool({ connectionString: databaseUrl });
  const suffix = randomBytes(5).toString('hex');
  const username = 'requests_test_' + suffix;
  const password = 'RequestsTest@2026';
  const ownerId = 'req-owner-' + suffix;
  const destinationId = 'req-dest-' + suffix;
  const deviceId = 'req-device-' + suffix;
  const legacyId = 'req-legacy-' + suffix;
  const ticketToken = 'test-token-' + 'x'.repeat(32);
  const tickets = new Map<string, { ticketId: number; publicId: string; externalId: string; type: string }>();
  const posted: string[] = [];
  let mode: 'offline' | 'pending' | 'completed' | 'rejected' = 'offline';
  let requesterId: string | undefined;
  let readerId: string | undefined;
  let server: Server | undefined;

  const remote = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://127.0.0.1');
    if (url.pathname !== '/api/v1/integracoes/solicitacoes' || req.headers.authorization !== 'Bearer ' + ticketToken) {
      res.writeHead(401).end();
      return;
    }
    let externalId = url.searchParams.get('externalId') || '';
    if (req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks).toString());
      externalId = input.externalId;
      posted.push(externalId);
      if (input.requesterEmail !== 'requests@example.com' || !input.description.includes('Motivo:')) {
        res.writeHead(400).end();
        return;
      }
      if (!tickets.has(externalId)) {
        tickets.set(externalId, {
          externalId, publicId: randomUUID(), ticketId: tickets.size + 1, type: input.type,
        });
      }
    }
    // Simula confirmação perdida depois de o servidor remoto persistir o chamado.
    if (mode === 'offline') {
      res.writeHead(503).end();
      return;
    }
    const ticket = tickets.get(externalId);
    if (!ticket) {
      res.writeHead(404).end();
      return;
    }
    const { type: _type, ...identifiers } = ticket;
    const status = { pending: 'Pendente de aprovação', completed: 'Concluída', rejected: 'Recusada' }[mode];
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      ...identifiers, status, updatedAt: new Date().toISOString(),
      checklistTotal: mode === 'completed' ? 2 : 0, checklistCompleted: mode === 'completed' ? 2 : 0,
      rejectionReason: mode === 'rejected' ? 'Motivo de teste' : null,
    }));
  });

  function stop(service: Server) {
    return new Promise<void>((resolve, reject) => service.close((err) => err ? reject(err) : resolve()));
  }
  t.after(async () => {
    if (server) await stop(server);
    await stop(remote);
    if (requesterId) {
      await db.query(`DELETE FROM audit_logs WHERE entity_id IN
        (SELECT id FROM movement_requests WHERE created_by_id = $1)`, [requesterId]);
      await db.query('DELETE FROM movement_requests WHERE created_by_id = $1', [requesterId]);
      await db.query('DELETE FROM system_users WHERE id = $1', [requesterId]);
    }
    if (readerId) await db.query('DELETE FROM system_users WHERE id = $1', [readerId]);
    await db.query('DELETE FROM devices WHERE id = $1', [deviceId]);
    await db.query('DELETE FROM collaborators WHERE id IN ($1, $2)', [ownerId, destinationId]);
    await db.end();
  });

  await new Promise<void>((resolve) => remote.listen(0, '127.0.0.1', resolve));
  const remoteUrl = 'http://127.0.0.1:' + (remote.address() as AddressInfo).port;
  Object.assign(process.env, {
    NODE_ENV: 'test', SKIP_VITE: 'true', ALLOW_MEMORY_FALLBACK: 'false',
    JWT_SECRET: 'isolated-postgres-test-secret-32-chars', DATABASE_URL: databaseUrl, PORT: '0',
    LISTEN_HOST: '127.0.0.1', INITIAL_ADMIN_USER: 'requests_test_admin', INITIAL_ADMIN_PASSWORD: password,
    REQUESTS_INTEGRATION_ENABLED: 'true', REQUESTS_ALLOW_HTTP: 'true',
    REQUESTS_TICKET_URL: remoteUrl, REQUESTS_TICKET_PUBLIC_URL: 'https://portal.example', REQUESTS_TICKET_TOKEN: ticketToken,
  });
  const { startServer } = await import('../server');
  server = await startServer();
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  async function api(path: string, method = 'GET', token?: string, body?: unknown) {
    const response = await fetch(base + '/api' + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  let ready = false;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if ((await api('/health')).body.database === 'connected') {
      ready = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  assert.ok(ready, 'A migração do banco de teste deve terminar antes do login.');
  const admin = await api('/auth/login', 'POST', undefined, { username: 'requests_test_admin', password });
  assert.equal(admin.status, 200, JSON.stringify(admin.body));
  const adminToken = admin.body.token;
  const user = await api('/users', 'POST', adminToken, {
    username, password, email: 'Requests@example.com', fullName: 'Solicitante Teste',
    role: 'operador', permissions: ['solicitacoes', 'solicitacoes_criar'],
  });
  assert.equal(user.status, 201, JSON.stringify(user.body));
  requesterId = user.body.data.id;
  const { body: { token } } = await api('/auth/login', 'POST', undefined, { username, password });
  assert.ok(token);

  await db.query("INSERT INTO collaborators (id, name) VALUES ($1, 'Responsável Teste'), ($2, 'Destino Teste')", [ownerId, destinationId]);
  await db.query(`INSERT INTO devices (id, tag, brand, model, imei_1, current_collaborator_id)
    VALUES ($1, $2, 'Marca', 'Modelo', $3, $4)`, [deviceId, 'TAG-' + suffix, 'IMEI-' + suffix, ownerId]);
  await db.query(`INSERT INTO movement_requests (id, request_type, created_by_id, requester_name)
    VALUES ($1, 'Entrega', $2, 'Solicitante Teste')`, [legacyId, requesterId]);

  const data = { collaboratorId: ownerId, deviceId, reason: 'Motivo de teste', notes: 'Observações registradas' };
  const requestKey = randomBytes(16).toString('hex');
  const post = (type: string, fields: typeof data & { destinationCollaboratorId?: string } = data, key = requestKey) =>
    api('/requests', 'POST', token, { type, data: fields, requestKey: key });
  assert.equal((await post('Entrega')).status, 400);
  assert.equal((await post('Devolução', { ...data, collaboratorId: destinationId })).status, 400);
  assert.equal((await post('Transferência', { ...data, destinationCollaboratorId: ownerId })).status, 400);

  const [first, replay] = await Promise.all([post('Devolução'), post('Devolução')]);
  assert.deepEqual([first.status, replay.status].sort(), [200, 201]);
  const id = first.body.data.id;
  assert.equal(id, replay.body.data.id);
  assert.equal(first.body.data.status, 'Aguardando integração');
  assert.equal(tickets.size, 1);
  assert.equal(posted.length, 1);

  const ageAttempt = () => db.query(
    "UPDATE movement_requests SET data = data #- '{integration,lastAttempt}' WHERE id = $1", [id],
  );
  const refresh = async () => {
    await ageAttempt();
    const { status, body } = await api('/requests/sync', 'POST', token, { requestId: id });
    assert.equal(status, 200, JSON.stringify(body));
    return body.data.find((row: { id: string }) => row.id === id);
  };
  mode = 'pending';
  const linked = await refresh();
  assert.equal(linked.status, 'Pendente de aprovação');
  assert.equal(tickets.size, 1);
  assert.deepEqual(posted, [id, id]);
  assert.match(linked.data.integration.ticketUrl, /^https:\/\/portal\.example\/chamados\//);
  assert.equal(linked.data.integration.requesterEmail, undefined);
  assert.equal(linked.data.integration.description, undefined);

  mode = 'completed';
  const completed = await refresh();
  assert.equal(completed.status, 'Concluída');
  assert.deepEqual(completed.data.integration.checklist, { total: 2, completed: 2 });
  assert.ok(completed.data.integration.completionObservedAt);
  mode = 'offline';
  const preserved = await refresh();
  assert.equal(preserved.status, 'Concluída');
  assert.match(preserved.data.integration.syncError, /503/);
  assert.deepEqual(preserved.data.integration.checklist, completed.data.integration.checklist);
  mode = 'rejected';
  const rejected = await refresh();
  assert.equal(rejected.status, 'Recusada');
  assert.equal(rejected.rejectionReason, 'Motivo de teste');

  mode = 'pending';
  assert.equal((await post('Substituição', data, randomBytes(16).toString('hex'))).status, 201);
  assert.equal((await post('Transferência', { ...data, destinationCollaboratorId: destinationId }, randomBytes(16).toString('hex'))).status, 201);
  assert.deepEqual([...tickets.values()].map((item) => item.type), ['Devolução', 'Substituição', 'Transferência']);
  assert.equal((await db.query('SELECT current_collaborator_id FROM devices WHERE id = $1', [deviceId])).rows[0].current_collaborator_id, ownerId);
  assert.equal((await db.query('SELECT id FROM movements WHERE device_id = $1', [deviceId])).rowCount, 0);
  assert.equal((await db.query("SELECT id FROM audit_logs WHERE entity_id = $1 AND action = 'CRIAR'", [id])).rowCount, 1);

  const own = await api('/requests', 'GET', token);
  assert.equal(own.body.data.find((row: { id: string }) => row.id === legacyId).type, 'Entrega');
  assert.equal((await api('/requests/' + id + '/approve', 'POST', adminToken, {})).status, 403);
  const otherUser = await api('/users', 'POST', adminToken, {
    username: username + '_reader', password, email: 'reader@example.com', fullName: 'Leitor Teste',
    role: 'operador', permissions: ['solicitacoes'],
  });
  assert.equal(otherUser.status, 201, JSON.stringify(otherUser.body));
  readerId = otherUser.body.data.id;
  const { body: { token: otherToken } } = await api('/auth/login', 'POST', undefined, { username: username + '_reader', password });
  assert.ok(otherToken);
  assert.deepEqual((await api('/requests/sync', 'POST', otherToken, { requestId: id })).body.data, []);
});
