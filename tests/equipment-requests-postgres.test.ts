import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { encrypt } from '../src/utils/crypto';

const databaseUrl = process.env.REQUESTS_TEST_DATABASE_URL;
const appDatabaseUrl = process.env.REQUESTS_TEST_APP_DATABASE_URL;

test('solicitações com PostgreSQL preservam escopo, custódia e histórico durante a sincronização', {
  skip: !databaseUrl && 'Configure REQUESTS_TEST_DATABASE_URL com um PostgreSQL isolado.',
}, async (t) => {
  const uri = new URL(databaseUrl!);
  assert.match(uri.pathname, /_test$/, 'Use um banco descartável com nome terminado em _test.');
  if (appDatabaseUrl) {
    const appUri = new URL(appDatabaseUrl);
    assert.equal(appUri.host, uri.host, 'As duas conexões devem apontar para o mesmo servidor de testes.');
    assert.equal(appUri.pathname, uri.pathname, 'As duas conexões devem usar o mesmo banco descartável.');
  }
  const db = new pg.Pool({ connectionString: databaseUrl });
  const suffix = randomBytes(5).toString('hex');
  const username = 'requests_test_' + suffix;
  const password = 'RequestsTest@2026';
  const ownerId = 'req-owner-' + suffix;
  const destinationId = 'req-dest-' + suffix;
  const deviceId = 'req-device-' + suffix;
  const legacyId = 'req-legacy-' + suffix;
  const legacyReturnId = 'req-return-' + suffix;
  const movementId = 'req-movement-' + suffix;
  const legacyDeliveryId = 'req-legacy-delivery-' + suffix;
  const legacyDeliveryMovementId = 'req-legacy-movement-' + suffix;
  const legacyStockId = 'req-legacy-stock-' + suffix;
  const lineId = 'req-line-' + suffix;
  const usedLineId = 'req-used-line-' + suffix;
  const ticketToken = 'test-token-' + 'x'.repeat(32);
  const tickets = new Map<string, { ticketId: number; publicId: string; externalId: string; type: string }>();
  const posted: string[] = [];
  const postedEmails: string[] = [];
  const postedBodies = new Map<string, string>();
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
      postedBodies.set(externalId, JSON.stringify(input));
      postedEmails.push(input.requesterEmail);
      if (!tickets.has(externalId) && input.requesterEmail !== 'requests@example.com') {
        res.writeHead(403).end();
        return;
      }
      if (!input.description.includes(input.type === 'Entrega' ? 'Funcionário:' : 'Motivo:')) {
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
    await db.query('DELETE FROM movements WHERE id = $1', [movementId]);
    await db.query('DELETE FROM movements WHERE id = $1', [legacyDeliveryMovementId]);
    await db.query('DELETE FROM phone_lines WHERE id IN ($1, $2)', [lineId, usedLineId]);
    await db.query('DELETE FROM devices WHERE id = $1', [deviceId]);
    await db.query('DELETE FROM devices WHERE id = $1', [legacyStockId]);
    await db.query('DELETE FROM collaborators WHERE id IN ($1, $2)', [ownerId, destinationId]);
    await db.end();
  });

  await new Promise<void>((resolve) => remote.listen(0, '127.0.0.1', resolve));
  const remoteUrl = 'http://127.0.0.1:' + (remote.address() as AddressInfo).port;
  Object.assign(process.env, {
    NODE_ENV: 'test', SKIP_VITE: 'true', ALLOW_MEMORY_FALLBACK: 'false',
    JWT_SECRET: 'isolated-postgres-test-secret-32-chars', DATABASE_URL: appDatabaseUrl || databaseUrl,
    DATABASE_ADMIN_URL: databaseUrl, PORT: '0',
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

  if (appDatabaseUrl) {
    const runtimeDb = new pg.Pool({ connectionString: appDatabaseUrl });
    try {
      const { rows: [permissions] } = await runtimeDb.query(`
        SELECT current_user AS role,
               has_table_privilege('public.movement_requests', 'SELECT') AS can_read,
               has_table_privilege('public.movement_requests', 'INSERT') AS can_insert,
               has_table_privilege('public.movement_requests', 'UPDATE') AS can_update,
               has_table_privilege('public.movement_requests', 'DELETE') AS can_delete
      `);
      assert.deepEqual(permissions, {
        role: 'iane_app', can_read: true, can_insert: true, can_update: true, can_delete: false,
      });
    } finally {
      await runtimeDb.end();
    }
  }

  const admin = await api('/auth/login', 'POST', undefined, { username: 'requests_test_admin', password });
  assert.equal(admin.status, 200, JSON.stringify(admin.body));
  const adminToken = admin.body.token;
  await api('/catalogs', 'GET', adminToken);
  const user = await api('/users', 'POST', adminToken, {
    username, password, email: 'Requests@example.com', fullName: 'Solicitante Teste',
    role: 'operador', permissions: ['solicitacoes', 'solicitacoes_criar'],
  });
  assert.equal(user.status, 201, JSON.stringify(user.body));
  requesterId = user.body.data.id;
  const { body: { token } } = await api('/auth/login', 'POST', undefined, { username, password });
  assert.ok(token);

  await db.query(`INSERT INTO collaborators (id, name, registration_id, department, role)
    VALUES ($1, 'Responsável Teste', $1, 'TI', 'Colaborador'), ($2, 'Destino Teste', $2, 'TI', 'Colaborador')`,
  [ownerId, destinationId]);
  await db.query(`INSERT INTO devices (id, tag, brand, model, imei_1, current_collaborator_id)
    VALUES ($1, $2, 'Marca', 'Modelo', $3, $4)`, [deviceId, 'TAG-' + suffix, 'IMEI-' + suffix, ownerId]);
  await db.query(`INSERT INTO movement_requests (id, request_type, created_by_id, requester_name)
    VALUES ($1, 'Entrega', $3, 'Solicitante Teste'), ($2, 'Devolução', $3, 'Solicitante Teste')`,
  [legacyId, legacyReturnId, requesterId]);

  const data = { collaboratorId: ownerId, deviceId, reason: 'Motivo de teste', notes: 'Observações registradas' };
  const requestKey = randomBytes(16).toString('hex');
  const post = (type: string, fields: Record<string, unknown> = data, key = requestKey) =>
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

  await t.test('Entrega sem colaborador, CPF restrito e reenvio idempotente', async () => {
    await db.query(`INSERT INTO phone_lines (id, phone_number, operator, status, current_collaborator_id)
      VALUES ($1, '11900000001', 'Vivo', 'Disponível', NULL),
             ($2, '11900000002', 'Vivo', 'Disponível', $3)`, [lineId, usedLineId, ownerId]);
    const options = await api('/requests/options?type=Entrega', 'GET', token);
    assert.equal(options.status, 200);
    assert.ok(options.body.data.lines.some((line: { id: string }) => line.id === lineId));
    assert.ok(!options.body.data.lines.some((line: { id: string }) => line.id === usedLineId));
    const cpf = '52998224725';
    const fields = {
      employeeName: 'Funcionário sem cadastro', cpf, position: 'Analista',
      department: options.body.data.departments[0].name,
      deliveryDate: '2027-01-15', isNewLine: 'Não', lineId,
      notes: 'O CPF 529.982.247-25 deve ficar restrito ao cadastro.',
    };
    const key = randomBytes(16).toString('hex');
    assert.equal((await post('Entrega', { ...fields, cpf: '11111111111' }, key)).status, 400);
    assert.equal((await post('Entrega', { ...fields, deliveryDate: '2027-02-30' }, key)).status, 400);
    assert.equal((await post('Entrega', { ...fields, lineId: usedLineId }, key)).status, 400);
    mode = 'offline';
    const pending = await post('Entrega', fields, key);
    mode = 'pending';
    assert.equal(pending.status, 201, JSON.stringify(pending.body));
    const delivery = pending.body.data;
    assert.equal(delivery.status, 'Aguardando integração');
    assert.equal(delivery.data.cpf, '529.***.**-25');
    assert.equal(delivery.data.employeeName, fields.employeeName);
    assert.equal(delivery.data.lineNumber, '11900000001');
    assert.equal(delivery.data.lineCarrier, 'Vivo');
    assert.doesNotMatch(JSON.stringify(delivery), /52998224725|529\.982\.247-25/);
    const saved = await db.query('SELECT data FROM movement_requests WHERE id = $1', [delivery.id]);
    assert.equal(saved.rows[0].data.cpf, cpf);
    assert.doesNotMatch(postedBodies.get(delivery.id)!, /cpf"\s*:|52998224725|529\.982\.247-25/i);
    const audit = await db.query('SELECT * FROM audit_logs WHERE entity_id = $1', [delivery.id]);
    assert.doesNotMatch(JSON.stringify(audit.rows), /52998224725|529\.982\.247-25/);
    await db.query("UPDATE movement_requests SET data = data #- '{integration,lastAttempt}' WHERE id = $1", [delivery.id]);
    const retry = await post('Entrega', fields, key);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.data.id, delivery.id);
    assert.equal(retry.body.data.status, 'Pendente de aprovação');
    assert.equal(retry.body.data.data.integration.ticketId, tickets.get(delivery.id)?.ticketId);
    assert.equal(posted.filter((entry) => entry === delivery.id).length, 2);
    assert.equal((await db.query('SELECT id FROM movement_requests WHERE id = $1', [delivery.id])).rowCount, 1);
    assert.equal((await db.query('SELECT current_collaborator_id FROM phone_lines WHERE id = $1', [lineId])).rows[0].current_collaborator_id, null);
    const newLine = await post('Entrega', { ...fields, isNewLine: 'Sim', lineId: '' }, randomBytes(16).toString('hex'));
    assert.equal(newLine.status, 201);
    assert.equal(newLine.body.data.data.isNewLine, 'Sim');
    assert.equal(newLine.body.data.data.lineNumber, undefined);
  });
  assert.equal((await db.query('SELECT current_collaborator_id FROM devices WHERE id = $1', [deviceId])).rows[0].current_collaborator_id, ownerId);
  assert.equal((await db.query('SELECT id FROM movements WHERE device_id = $1', [deviceId])).rowCount, 0);
  assert.equal((await db.query("SELECT id FROM audit_logs WHERE entity_id = $1 AND action = 'CRIAR'", [id])).rowCount, 1);

  const own = await api('/requests', 'GET', token);
  assert.equal(own.body.data.find((row: { id: string }) => row.id === legacyId).type, 'Entrega');
  assert.equal((await api('/requests/' + id + '/approve', 'POST', adminToken, {})).status, 403);
  assert.equal((await api('/requests/' + id + '/reject', 'POST', adminToken, {})).status, 403);
  const otherUser = await api('/users', 'POST', adminToken, {
    username: username + '_reader', password, email: 'reader@example.com', fullName: 'Leitor Teste',
    role: 'operador', permissions: ['solicitacoes'],
  });
  assert.equal(otherUser.status, 201, JSON.stringify(otherUser.body));
  readerId = otherUser.body.data.id;
  const { body: { token: otherToken } } = await api('/auth/login', 'POST', undefined, { username: username + '_reader', password });
  assert.ok(otherToken);
  assert.deepEqual((await api('/requests/sync', 'POST', otherToken, { requestId: id })).body.data, []);

  await t.test('Entrega legada valida o CPF cadastrado no servidor e mantém a máscara', async () => {
    const cpf = '52998224725';
    await db.query(
      'UPDATE collaborators SET data = jsonb_build_object(\'cpf\', $2::text) WHERE id = $1',
      [ownerId, encrypt(cpf)],
    );
    await db.query(
      'UPDATE collaborators SET data = jsonb_build_object(\'cpf\', $2::text) WHERE id = $1',
      [destinationId, '11144477735'],
    );
    await db.query(`INSERT INTO devices (id, tag, brand, model, status)
      VALUES ($1, $1, 'Marca', 'Modelo', 'Disponível')`, [legacyStockId]);
    await db.query(`INSERT INTO movement_requests (id, request_type, created_by_id, requester_name, data)
      VALUES ($1, 'Entrega', $2, 'Solicitante Teste', $3::jsonb)`,
    [legacyDeliveryId, requesterId, JSON.stringify({ employeeName: 'Funcionário legado', cpf: '529.982.247-25' })]);

    const original = await api('/requests', 'GET', adminToken);
    assert.equal(original.body.data.find((row: { id: string }) => row.id === legacyDeliveryId).data.cpf, '529.***.**-25');
    const url = '/requests/' + legacyDeliveryId + '/approve';
    const payload = (destination: string, deviceDestination = destination) => ({
      type: 'Entrega',
      cpf,
      expected: { devices: [{ id: legacyStockId, status: 'Disponível' }] },
      devices: [{ id: legacyStockId, assetTag: legacyStockId, brand: 'Marca', model: 'Modelo',
        status: 'Em uso', currentCollaboratorId: deviceDestination }],
      movements: [{ id: legacyDeliveryMovementId, deviceId: legacyStockId, type: 'Entrega',
        date: '2026-12-22', registeredBy: 'TI', destinationCollaboratorId: destination }],
    });
    assert.equal((await api(url, 'POST', token, payload(ownerId))).status, 403);
    const mismatch = await api(url, 'POST', adminToken, payload(destinationId));
    assert.equal(mismatch.status, 400);
    assert.match(mismatch.body.message, /mesmo CPF/);
    assert.doesNotMatch(JSON.stringify(mismatch.body), /52998224725|11144477735/);
    assert.equal((await api(url, 'POST', adminToken, payload(ownerId, destinationId))).status, 400);
    const unchanged = await db.query('SELECT status FROM movement_requests WHERE id = $1', [legacyDeliveryId]);
    assert.equal(unchanged.rows[0].status, 'Pendente de aprovação');
    assert.equal((await db.query('SELECT id FROM movements WHERE id = $1', [legacyDeliveryMovementId])).rowCount, 0);
    assert.equal((await db.query('SELECT current_collaborator_id FROM devices WHERE id = $1', [legacyStockId])).rows[0].current_collaborator_id, null);

    const approved = await api(url, 'POST', adminToken, payload(ownerId));
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.data.request.status, 'Aprovada');
    assert.equal(approved.body.data.request.data.cpf, '529.***.**-25');
    assert.deepEqual(approved.body.data.request.movementIds, [legacyDeliveryMovementId]);
    assert.equal((await db.query('SELECT current_collaborator_id FROM devices WHERE id = $1', [legacyStockId])).rows[0].current_collaborator_id, ownerId);
    assert.equal((await api(url, 'POST', adminToken, payload(ownerId))).status, 409);
  });

  await t.test('admin resolve pendências legadas com decisão única e registra a movimentação', async () => {
    assert.equal((await api('/requests/' + legacyId + '/reject', 'POST', token, { reason: 'Sem autorização' })).status, 403);
    const refused = await api('/requests/' + legacyId + '/reject', 'POST', adminToken, { reason: 'Pendência encerrada' });
    assert.equal(refused.status, 200, JSON.stringify(refused.body));
    assert.equal(refused.body.data.status, 'Recusada');
    assert.equal(refused.body.data.rejectionReason, 'Pendência encerrada');
    assert.equal((await api('/requests/' + legacyId + '/reject', 'POST', adminToken, {})).status, 409);

    const payload = {
      type: 'Devolução',
      expected: { devices: [{ id: deviceId, status: 'Disponível', currentCollaboratorId: ownerId }] },
      devices: [{ id: deviceId, assetTag: 'TAG-' + suffix, brand: 'Marca', model: 'Modelo', imei1: 'IMEI-' + suffix, status: 'Disponível' }],
      movements: [{ id: movementId, deviceId, type: 'Devolução', date: '2026-12-22', registeredBy: 'TI', originCollaboratorId: ownerId }],
    };
    const url = '/requests/' + legacyReturnId + '/approve';
    assert.equal((await api(url, 'POST', token, payload)).status, 403);
    const result = await api(url, 'POST', adminToken, payload);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.data.request.status, 'Aprovada');
    assert.deepEqual(result.body.data.request.movementIds, [movementId]);
    assert.equal(result.body.data.movements[0].requestApproval.requestId, legacyReturnId);
    assert.equal((await db.query('SELECT current_collaborator_id FROM devices WHERE id = $1', [deviceId])).rows[0].current_collaborator_id, null);
    assert.equal((await api(url, 'POST', adminToken, payload)).status, 409);
    assert.equal((await db.query('SELECT id FROM movements WHERE device_id = $1', [deviceId])).rowCount, 1);
    await db.query('UPDATE devices SET current_collaborator_id = $2 WHERE id = $1', [deviceId, ownerId]);
  });

  await t.test('após correção cadastral, a atualização feita por outro usuário reenvia o mesmo externalId com o e-mail do solicitante', async () => {
    const wrongEmail = 'typo@example.com';
    await db.query('UPDATE system_users SET email = $2 WHERE id = $1', [requesterId, wrongEmail]);
    const key = randomBytes(16).toString('hex');
    const initial = await post('Devolução', data, key);
    assert.equal(initial.status, 201, JSON.stringify(initial.body));
    const retryId = initial.body.data.id;
    assert.equal(initial.body.data.status, 'Aguardando integração');
    assert.match(initial.body.data.data.integration.syncError, /única conta ativa vinculada/);
    assert.equal(tickets.has(retryId), false);

    const corrected = await api('/users/' + requesterId, 'PUT', adminToken, { email: 'requests@example.com' });
    assert.equal(corrected.status, 200, JSON.stringify(corrected.body));
    // Registros gravados antes da correção do cliente podem conter um e-mail antigo na integração.
    await db.query(`UPDATE movement_requests
      SET data = jsonb_set(data #- '{integration,lastAttempt}', '{integration,requesterEmail}', to_jsonb($2::text))
      WHERE id = $1`, [retryId, wrongEmail]);
    const synced = await api('/requests/sync', 'POST', adminToken, { requestId: retryId });
    assert.equal(synced.status, 200, JSON.stringify(synced.body));
    const row = synced.body.data.find((request: { id: string }) => request.id === retryId);
    assert.equal(row.status, 'Pendente de aprovação');
    assert.equal(row.data.integration.syncError, null);
    assert.deepEqual(posted.slice(-2), [retryId, retryId]);
    assert.deepEqual(postedEmails.slice(-2), [wrongEmail, 'requests@example.com']);
    assert.equal(row.data.integration.ticketId, tickets.get(retryId)?.ticketId);
    assert.equal((await db.query('SELECT id FROM movement_requests WHERE id = $1', [retryId])).rowCount, 1);
  });
});
