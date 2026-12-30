import test from 'node:test';
import assert from 'node:assert/strict';
import { canCreateRequests, canReadRequests } from '../src/config/requestAccess';
import { maskDeliveryCpf, parseDeliveryCpf, validateDeliveryFields } from '../src/config/requestDelivery';
import { canAccessModule, canReadSharedData } from '../src/config/moduleAccess';
import { parseTicketProgress, requestTicketProgress, ticketPortalLink, TicketSyncError } from '../src/lib/equipmentRequests';

const wire = {
  externalId: 'request-abcd1234',
  ticketId: 1,
  publicId: '43adf720-4d81-4556-9406-8eff39a1a001',
  status: 'Em andamento',
  updatedAt: '2026-12-22T12:00:00Z',
  checklistTotal: 5,
  checklistCompleted: 2,
  rejectionReason: null,
};

test('Entrega valida os dígitos do CPF e nunca mostra o valor integral', () => {
  assert.equal(parseDeliveryCpf('529.982.247-25'), '52998224725');
  for (const invalid of ['52998224726', '11111111111', '5299822472', 'x52998224725']) {
    assert.equal(parseDeliveryCpf(invalid), undefined);
  }
  assert.equal(maskDeliveryCpf('52998224725'), '529.***.**-25');
  assert.equal(maskDeliveryCpf('529.***.**-25'), '529.***.**-25');
  assert.equal(maskDeliveryCpf('CPF legado inválido'), '***');
  const fields = {
    employeeName: 'Funcionário Teste', cpf: '529.982.247-25', position: 'Analista', department: 'TI',
    deliveryDate: '2028-02-29', isNewLine: 'Sim',
  };
  assert.deepEqual(validateDeliveryFields(fields), {});
  assert.deepEqual(Object.keys(validateDeliveryFields({ ...fields, deliveryDate: '2027-02-29', isNewLine: 'Não' })), ['deliveryDate', 'lineId']);
});

test('as permissões de consulta e abertura são independentes', () => {
  assert.equal(canCreateRequests(['all', 'solicitacoes']), false);
  assert.equal(canCreateRequests(['solicitacoes_criar']), true);
  assert.equal(canReadRequests('operador', ['solicitacoes_criar']), false);
  assert.equal(canReadRequests('operador', ['solicitacoes']), true);
});

test('acesso exclusivo a Solicitações não autoriza o Dashboard nem a sincronização geral', () => {
  for (const permission of ['solicitacoes', 'solicitacoes_criar']) {
    const user = { role: 'visualizador', permissions: [permission] };
    assert.equal(canAccessModule(user, 'solicitacoes'), true);
    assert.equal(canAccessModule(user, 'dashboard'), false);
    assert.equal(canReadSharedData(user), false);
  }

  const user = { role: 'visualizador', permissions: ['linhas'] };
  assert.equal(canAccessModule(user, 'linhas'), true);
  assert.equal(canAccessModule(user, 'dashboard'), false);
  assert.equal(canReadSharedData(user), true);
});

test('normaliza os campos de checklist da API atual e valida a resposta', () => {
  assert.deepEqual(parseTicketProgress(wire, wire.externalId).checklist, { total: 5, completed: 2 });
  assert.throws(() => parseTicketProgress(wire, 'request-other'), TicketSyncError);
  assert.throws(() => parseTicketProgress({ ...wire, checklistTotal: 1 }, wire.externalId), TicketSyncError);
  assert.throws(() => parseTicketProgress({ ...wire, status: 'inexistente' }, wire.externalId), TicketSyncError);
  assert.throws(() => parseTicketProgress({ ...wire, publicId: '../login' }, wire.externalId), TicketSyncError);
});

test('usa HTTPS, Bearer e a mesma chave para abrir e consultar o chamado', async (t) => {
  const oldUrl = process.env.REQUESTS_TICKET_URL;
  const oldToken = process.env.REQUESTS_TICKET_TOKEN;
  const oldAllowHttp = process.env.REQUESTS_ALLOW_HTTP;
  const oldPortal = process.env.REQUESTS_TICKET_PUBLIC_URL;
  t.after(() => {
    for (const [name, value] of Object.entries({
      REQUESTS_TICKET_URL: oldUrl, REQUESTS_TICKET_TOKEN: oldToken, REQUESTS_ALLOW_HTTP: oldAllowHttp,
      REQUESTS_TICKET_PUBLIC_URL: oldPortal,
    })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  process.env.REQUESTS_TICKET_TOKEN = 'x'.repeat(40);
  process.env.REQUESTS_TICKET_URL = 'http://chamados.example';
  process.env.REQUESTS_ALLOW_HTTP = 'false';
  await assert.rejects(requestTicketProgress(wire.externalId), /HTTPS/);
  process.env.REQUESTS_TICKET_URL = 'https://chamados.example';
  process.env.REQUESTS_TICKET_PUBLIC_URL = 'https://portal.example';
  assert.equal(ticketPortalLink(wire.publicId), 'https://portal.example/chamados/' + wire.publicId);
  assert.equal(ticketPortalLink('../login'), undefined);

  const observed: string[] = [];
  const mock = t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    assert.equal(url.origin, 'https://chamados.example');
    assert.equal(url.pathname, '/api/v1/integracoes/solicitacoes');
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer ' + 'x'.repeat(40));
    observed.push(init.method === 'POST' ? JSON.parse(String(init.body)).externalId : url.searchParams.get('externalId'));
    return Response.json(wire);
  });
  await requestTicketProgress(wire.externalId, {
    requesterEmail: 'teste@example.com', type: 'Devolução', description: 'Devolução de teste',
  });
  await requestTicketProgress(wire.externalId);
  assert.deepEqual(observed, [wire.externalId, wire.externalId]);

  mock.mock.mockImplementation(async () => new Response(null, { status: 429, headers: { 'Retry-After': '42' } }));
  await assert.rejects(requestTicketProgress(wire.externalId), { retryAfterSeconds: 42 });
});
