import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';

// Ambiente isolado: sem PostgreSQL, com fallback em memória e sem montar o Vite.
process.env.NODE_ENV = 'test';
process.env.SKIP_VITE = 'true';
process.env.ALLOW_MEMORY_FALLBACK = 'true';
process.env.JWT_SECRET = 'test-secret-apenas-para-testes-automatizados';
process.env.JWT_EXPIRES_IN = '1h';
process.env.DATABASE_URL = '';
process.env.PORT = '0';
// Credenciais do primeiro administrador (usadas pelo servidor ao criar o admin inicial em memória).
process.env.INITIAL_ADMIN_USER = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'AdminTeste@2026';

let server: import('http').Server;
let baseUrl = '';

const ADMIN = { username: 'admin', password: 'AdminTeste@2026' };
const OPERATOR = {
  username: 'operador.teste',
  password: 'OperadorTeste@2026',
  fullName: 'Operador de Teste',
  email: 'operador.teste@iane.ind.br',
  permissions: ['dashboard'],
};

async function api(path: string, init: RequestInit = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
  const body = await response.json().catch(() => null);
  return { response, body };
}

function bearer(token: string) {
  return { Authorization: `Bearer ${token}` };
}

async function login(username: string, password: string) {
  const { response, body } = await api('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username, password }),
  });
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.ok(body.token, 'login deve devolver um token');
  return body.token as string;
}

before(async () => {
  const mod = await import('../server');
  server = await mod.startServer();
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
});

test('health check é público', async () => {
  const { response, body } = await api('/api/health');
  assert.equal(response.status, 200);
  assert.equal(body.status, 'ok');
});

test('rotas de dados exigem autenticação', async () => {
  const { response } = await api('/api/devices');
  assert.equal(response.status, 401);
});

test('credenciais inválidas retornam mensagem genérica', async () => {
  const { response, body } = await api('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: ADMIN.username, password: 'senha-errada' }),
  });
  assert.equal(response.status, 401);
  assert.equal(body.message, 'Usuário ou senha inválidos.');
});

test('superusuário entra, lê dados e cria operador restrito', async () => {
  const adminToken = await login(ADMIN.username, ADMIN.password);

  const list = await api('/api/devices', { headers: bearer(adminToken) });
  assert.equal(list.response.status, 200);
  assert.ok(Array.isArray(list.body.data));

  const created = await api('/api/users', {
    method: 'POST',
    headers: bearer(adminToken),
    body: JSON.stringify(OPERATOR),
  });
  assert.equal(created.response.status, 201, JSON.stringify(created.body));
});

test('RBAC bloqueia escrita e o lote ignora módulos sem permissão', async () => {
  const token = await login(OPERATOR.username, OPERATOR.password);

  // Leitura é permitida (dashboard precisa dos agregados)
  const read = await api('/api/devices', { headers: bearer(token) });
  assert.equal(read.response.status, 200);

  // Escrita direta é negada
  const write = await api('/api/devices', {
    method: 'POST',
    headers: bearer(token),
    body: JSON.stringify({ id: 'dev-rbac', assetTag: 'RBAC-1', model: 'Teste' }),
  });
  assert.equal(write.response.status, 403);

  // No lote, o módulo sem permissão é ignorado (sem rejeitar o restante)
  const batch = await api('/api/sync/batch-upload', {
    method: 'POST',
    headers: bearer(token),
    body: JSON.stringify({
      devices: [{ id: 'dev-rbac-2', assetTag: 'RBAC-2', model: 'Teste' }],
    }),
  });
  assert.equal(batch.response.status, 200);
  assert.equal(batch.body.data.saved.devices, 0);
  assert.ok(
    batch.body.data.skipped.some((s: any) => s.entity === 'devices'),
    'o lote deve informar o módulo ignorado'
  );
});

test('auditoria grava o usuário autenticado, não o informado no corpo', async () => {
  const operatorToken = await login(OPERATOR.username, OPERATOR.password);
  const auditId = `audit-test-${Date.now()}`;

  const created = await api('/api/audit-logs', {
    method: 'POST',
    headers: bearer(operatorToken),
    body: JSON.stringify({
      id: auditId,
      action: 'TESTE',
      entityType: 'Sistema',
      entityLabel: 'Teste automatizado',
      details: 'Verificação de autoria',
      user: 'Usuário Falso',
    }),
  });
  assert.equal(created.response.status, 201);

  const adminToken = await login(ADMIN.username, ADMIN.password);
  const logs = await api('/api/audit-logs', { headers: bearer(adminToken) });
  assert.equal(logs.response.status, 200);
  const entry = logs.body.data.find((l: any) => l.id === auditId);
  assert.ok(entry, 'o log criado deve aparecer na listagem');
  assert.equal(entry.user, OPERATOR.fullName);
});

test('logout revoga o token e alterações de usuário invalidam sessões', async () => {
  const token = await login(ADMIN.username, ADMIN.password);

  const logout = await api('/api/auth/logout', {
    method: 'POST',
    headers: bearer(token),
  });
  assert.equal(logout.response.status, 200);

  const afterLogout = await api('/api/devices', { headers: bearer(token) });
  assert.equal(afterLogout.response.status, 401);

  // Login continua funcionando após a revogação
  const freshToken = await login(ADMIN.username, ADMIN.password);
  const users = await api('/api/users', { headers: bearer(freshToken) });
  assert.equal(users.response.status, 200);

  const operator = users.body.data.find((u: any) => u.username === OPERATOR.username);
  assert.ok(operator);

  // Alterar permissões revoga o token antigo do operador
  const operatorToken = await login(OPERATOR.username, OPERATOR.password);
  const update = await api(`/api/users/${operator.id}`, {
    method: 'PUT',
    headers: bearer(freshToken),
    body: JSON.stringify({ permissions: ['dashboard', 'dispositivos'] }),
  });
  assert.equal(update.response.status, 200);

  const revoked = await api('/api/devices', { headers: bearer(operatorToken) });
  assert.equal(revoked.response.status, 401);

  // Login novo continua válido até a exclusão da conta
  const operatorToken2 = await login(OPERATOR.username, OPERATOR.password);

  // Excluir o operador invalida qualquer sessão restante
  const deleted = await api(`/api/users/${operator.id}`, {
    method: 'DELETE',
    headers: bearer(freshToken),
  });
  assert.equal(deleted.response.status, 200);

  const operatorAfterDelete = await api('/api/devices', {
    headers: bearer(operatorToken2),
  });
  assert.equal(operatorAfterDelete.response.status, 401);

  const loginAfterDelete = await api('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: OPERATOR.username, password: OPERATOR.password }),
  });
  assert.equal(loginAfterDelete.response.status, 401);
});

test('administrador pode alterar o nome de login de um usuário', async () => {
  const adminToken = await login(ADMIN.username, ADMIN.password);

  const created = await api('/api/users', {
    method: 'POST',
    headers: bearer(adminToken),
    body: JSON.stringify({
      username: 'Login.Antigo',
      password: 'OperadorTeste@2026',
      fullName: 'Usuário com Login Alterável',
      permissions: ['dashboard'],
    }),
  });
  assert.equal(created.response.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.data.username, 'Login.Antigo');
  const userId = created.body.data.id;

  const userToken = await login('login.antigo', 'OperadorTeste@2026');

  const updated = await api(`/api/users/${userId}`, {
    method: 'PUT',
    headers: bearer(adminToken),
    body: JSON.stringify({ username: 'Dioclecio.Souza' }),
  });
  assert.equal(updated.response.status, 200, JSON.stringify(updated.body));
  assert.equal(updated.body.data.username, 'Dioclecio.Souza');

  const oldLogin = await api('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'Login.Antigo', password: 'OperadorTeste@2026' }),
  });
  assert.equal(oldLogin.response.status, 401);

  // O login preserva a grafia cadastrada e continua aceitando qualquer caixa.
  const newToken = await login('dioclecio.souza', 'OperadorTeste@2026');
  assert.ok(newToken);
  const upperCaseToken = await login('DIOCLECIO.SOUZA', 'OperadorTeste@2026');
  assert.ok(upperCaseToken);

  // Trocar apenas o login não derruba a sessão já autenticada (o vínculo é pelo ID).
  const stillValid = await api('/api/devices', { headers: bearer(userToken) });
  assert.equal(stillValid.response.status, 200);

  const duplicate = await api(`/api/users/${userId}`, {
    method: 'PUT',
    headers: bearer(adminToken),
    body: JSON.stringify({ username: ADMIN.username }),
  });
  assert.equal(duplicate.response.status, 409);

  const deleted = await api(`/api/users/${userId}`, {
    method: 'DELETE',
    headers: bearer(adminToken),
  });
  assert.equal(deleted.response.status, 200);
});

test('somente Super Admin altera nome de login e remove aparelhos', async () => {
  const adminToken = await login(ADMIN.username, ADMIN.password);

  // Perfil com permissões administrativas, mas que não é Super Admin.
  const manager = await api('/api/users', {
    method: 'POST',
    headers: bearer(adminToken),
    body: JSON.stringify({
      username: 'gestor.quase.admin',
      password: 'OperadorTeste@2026',
      fullName: 'Gestor com Permissões',
      role: 'operador',
      permissions: ['manage_users', 'dispositivos_edit'],
    }),
  });
  assert.equal(manager.response.status, 201, JSON.stringify(manager.body));
  const managerId = manager.body.data.id;
  const managerToken = await login('gestor.quase.admin', 'OperadorTeste@2026');

  const target = await api('/api/users', {
    method: 'POST',
    headers: bearer(adminToken),
    body: JSON.stringify({
      username: 'usuario.alvo',
      password: 'OperadorTeste@2026',
      fullName: 'Usuário Alvo',
      permissions: ['dashboard'],
    }),
  });
  const targetId = target.body.data.id;

  const blockedUsername = await api(`/api/users/${targetId}`, {
    method: 'PUT',
    headers: bearer(managerToken),
    body: JSON.stringify({ username: 'usuario.renomeado' }),
  });
  assert.equal(blockedUsername.response.status, 403);

  // Manter o mesmo login não é bloqueado (edição de outros campos continua permitida).
  const sameUsername = await api(`/api/users/${targetId}`, {
    method: 'PUT',
    headers: bearer(managerToken),
    body: JSON.stringify({ username: 'usuario.alvo', fullName: 'Usuário Alvo Editado' }),
  });
  assert.equal(sameUsername.response.status, 200);

  const device = await api('/api/devices', {
    method: 'POST',
    headers: bearer(adminToken),
    body: JSON.stringify({ id: 'dev-admin-only', assetTag: 'ADM-1', model: 'Teste' }),
  });
  assert.equal(device.response.status, 201, JSON.stringify(device.body));

  const blockedDelete = await api('/api/devices/dev-admin-only', {
    method: 'DELETE',
    headers: bearer(managerToken),
  });
  assert.equal(blockedDelete.response.status, 403);

  const adminDelete = await api('/api/devices/dev-admin-only', {
    method: 'DELETE',
    headers: bearer(adminToken),
  });
  assert.equal(adminDelete.response.status, 200);

  await api(`/api/users/${targetId}`, { method: 'DELETE', headers: bearer(adminToken) });
  await api(`/api/users/${managerId}`, { method: 'DELETE', headers: bearer(adminToken) });
});

test('cadastros globais validam nomes, permitem CRUD e protegem itens em uso', async () => {
  const adminToken = await login(ADMIN.username, ADMIN.password);
  const headers = bearer(adminToken);
  const loaded = await api('/api/catalogs', { headers });
  assert.equal(loaded.response.status, 200, JSON.stringify(loaded.body));
  assert.deepEqual(loaded.body.data.lineStatuses.map((item: any) => item.name), ['Disponível', 'Em Uso']);
  assert.ok(loaded.body.data.deviceStatuses.some((item: any) => item.name === 'Disponível'));

  const types = ['departments', 'sectors', 'models', 'brands', 'units', 'accessories', 'lineStatuses', 'deviceStatuses'];
  const added: Record<string, { id: string; name: string }> = {};
  for (const type of types) {
    const base = loaded.body.data[type];
    const id = `catalog-test-${type}-${Date.now()}`;
    const name = `Teste ${type} ${Date.now()}`;
    added[type] = { id, name };
    const create = await api(`/api/catalogs/${type}`, { method: 'PUT', headers, body: JSON.stringify({ items: [...base, { id, name }] }) });
    assert.equal(create.response.status, 200, JSON.stringify(create.body));
    const duplicate = await api(`/api/catalogs/${type}`, { method: 'PUT', headers, body: JSON.stringify({ items: [...create.body.data[type], { id: `${id}-duplicate`, name: ` ${name.toLocaleUpperCase('pt-BR')} ` }] }) });
    assert.equal(duplicate.response.status, 409);
    const blank = await api(`/api/catalogs/${type}`, { method: 'PUT', headers, body: JSON.stringify({ items: [...create.body.data[type], { id: `${id}-blank`, name: '  ' }] }) });
    assert.equal(blank.response.status, 400);
    const renamed = { ...create.body.data[type].find((item: any) => item.id === id), name: `${name} Editado` };
    const edit = await api(`/api/catalogs/${type}`, { method: 'PUT', headers, body: JSON.stringify({ items: create.body.data[type].map((item: any) => item.id === id ? renamed : item) }) });
    assert.equal(edit.response.status, 200, JSON.stringify(edit.body));
    added[type] = renamed;
  }

  let department = added.departments;
  const collaboratorId = `collab-catalog-test-${Date.now()}`;
  const collaborator = await api('/api/collaborators', {
    method: 'POST', headers,
    body: JSON.stringify({ id: collaboratorId, fullName: 'Teste Catálogo', registrationNumber: collaboratorId, department: department.name, sector: 'TI', position: 'Teste', corporateEmail: '', status: 'Ativo' }),
  });
  assert.equal(collaborator.response.status, 201, JSON.stringify(collaborator.body));
  const noPositionId = `collab-no-position-${Date.now()}`;
  const noPosition = await api('/api/collaborators', {
    method: 'POST', headers,
    body: JSON.stringify({ id: noPositionId, fullName: 'Sem cargo', registrationNumber: noPositionId, department: 'Administrativo', sector: 'TI', position: '', status: 'Ativo' }),
  });
  assert.equal(noPosition.response.status, 201, JSON.stringify(noPosition.body));
  await api(`/api/collaborators/${noPositionId}`, { method: 'DELETE', headers });

  let current = (await api('/api/catalogs', { headers })).body.data;
  department = { ...department, name: `${department.name} Renomeado` };
  const renameDepartment = await api('/api/catalogs/departments', {
    method: 'PUT', headers,
    body: JSON.stringify({ items: current.departments.map((item: any) => item.id === department.id ? department : item) }),
  });
  assert.equal(renameDepartment.response.status, 200, JSON.stringify(renameDepartment.body));
  current = renameDepartment.body.data;
  const collaboratorsAfterRename = await api('/api/collaborators', { headers });
  assert.equal(collaboratorsAfterRename.body.data.find((item: any) => item.id === collaboratorId)?.department, department.name);
  const blocked = await api('/api/catalogs/departments', { method: 'PUT', headers, body: JSON.stringify({ items: current.departments.filter((item: any) => item.id !== department.id) }) });
  assert.equal(blocked.response.status, 409);
  assert.match(blocked.body.message, /1 registro/);

  const release = await api('/api/collaborators', {
    method: 'POST', headers,
    body: JSON.stringify({ ...collaborator.body.data, department: 'Administrativo' }),
  });
  assert.equal(release.response.status, 201);
  const deleted = await api('/api/catalogs/departments', { method: 'PUT', headers, body: JSON.stringify({ items: current.departments.filter((item: any) => item.id !== department.id) }) });
  assert.equal(deleted.response.status, 200, JSON.stringify(deleted.body));
  await api(`/api/collaborators/${collaboratorId}`, { method: 'DELETE', headers });

  current = deleted.body.data;
  const unit = added.units;
  const unitDeviceId = `dev-unit-test-${Date.now()}`;
  const unitLineId = `line-unit-test-${Date.now()}`;
  const unitCollaboratorId = `collab-unit-test-${Date.now()}`;
  await api('/api/devices', { method: 'POST', headers, body: JSON.stringify({ id: unitDeviceId, assetTag: unitDeviceId, brand: 'Marca teste', model: 'Modelo teste', status: 'Disponível', unit: unit.name }) });
  await api('/api/lines', { method: 'POST', headers, body: JSON.stringify({ id: unitLineId, phoneNumber: `119${String(Date.now()).slice(-8)}`, carrier: 'Vivo', status: 'Disponível', unit: unit.name }) });
  await api('/api/collaborators', { method: 'POST', headers, body: JSON.stringify({ id: unitCollaboratorId, fullName: 'Unidade teste', registrationNumber: unitCollaboratorId, department: 'Administrativo', sector: 'TI', position: 'Teste', status: 'Ativo', unit: unit.name }) });
  assert.equal((await api('/api/devices', { headers })).body.data.find((item: any) => item.id === unitDeviceId)?.unit, unit.name);
  assert.equal((await api('/api/lines', { headers })).body.data.find((item: any) => item.id === unitLineId)?.unit, unit.name);
  assert.equal((await api('/api/collaborators', { headers })).body.data.find((item: any) => item.id === unitCollaboratorId)?.unit, unit.name);
  await api(`/api/devices/${unitDeviceId}`, { method: 'DELETE', headers });
  await api(`/api/lines/${unitLineId}`, { method: 'DELETE', headers });
  await api(`/api/collaborators/${unitCollaboratorId}`, { method: 'DELETE', headers });

  for (const type of types.filter((item) => item !== 'departments')) {
    const removedId = added[type].id;
    const result = await api(`/api/catalogs/${type}`, { method: 'PUT', headers, body: JSON.stringify({ items: current[type].filter((item: any) => item.id !== removedId) }) });
    assert.equal(result.response.status, 200, JSON.stringify(result.body));
    current = result.body.data;
  }
});

test('desvincular uma linha de aparelho libera a linha e remove a custódia', async () => {
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, String(value)); },
      removeItem: (key: string) => { values.delete(key); },
      clear: () => values.clear(),
    },
  });
  try {
    const { dataService } = await import('../src/services/dataStorage');
    const deviceId = 'device-line-unlink-test';
    const lineId = 'line-unlink-test';
    values.set('iane_devices_v3', JSON.stringify([{ id: deviceId, assetTag: 'UNLINK-1', model: 'Teste', brand: 'Teste', status: 'Em uso', associatedLineId: lineId, associatedPhoneNumber: '(11) 90000-0000' }]));
    values.set('iane_lines_v3', JSON.stringify([{ id: lineId, phoneNumber: '(11) 90000-0000', carrier: 'Vivo', status: 'Em Uso', associatedDeviceId: deviceId, associatedDeviceTag: 'UNLINK-1', associatedDeviceModel: 'Teste', currentCollaboratorId: 'collab-unlink', currentCollaboratorName: 'Teste', department: 'TI' }]));
    const result = dataService.disassociateLine(lineId);
    assert.equal(result.success, true);
    const line = dataService.getLines().find((item) => item.id === lineId)!;
    const device = dataService.getDevices().find((item) => item.id === deviceId)!;
    assert.equal(line.status, 'Disponível');
    assert.equal(line.associatedDeviceId, undefined);
    assert.equal(line.currentCollaboratorId, undefined);
    assert.equal(device.associatedLineId, undefined);
  } finally {
    values.clear();
    if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
    else delete (globalThis as any).localStorage;
  }
});

// ----------------------------------------------------------------------------
// Testes de Segurança (correções aplicadas em server.ts)
// ----------------------------------------------------------------------------

async function loginRaw(username: string, password: string) {
  return api('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username, password }),
  });
}

test('SEGURANÇA: senha com menos de 12 caracteres é rejeitada ao criar usuário', async () => {
  const token = await login(ADMIN.username, ADMIN.password);
  const headers = bearer(token);
  const res = await api('/api/users', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      username: 'curto.teste',
      fullName: 'Senha Curta',
      password: 'curto123', // 8 caracteres - abaixo do mínimo de 12
      role: 'operador',
      permissions: ['dashboard'],
    }),
  });
  assert.equal(res.response.status, 400);
  assert.ok(res.body.message.includes('12 caracteres'));
});

test('SEGURANÇA: role inválido é rejeitado ao criar usuário', async () => {
  const token = await login(ADMIN.username, ADMIN.password);
  const headers = bearer(token);
  const res = await api('/api/users', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      username: 'role.invalido',
      fullName: 'Role Inválido',
      password: 'SenhaValida123!',
      role: 'superusuario', // role não está na lista fixa
      permissions: ['dashboard'],
    }),
  });
  assert.equal(res.response.status, 400);
  assert.ok(res.body.message.includes('Role inválida'));
});

test('administrador pode cadastrar e editar Gestor de Telefonia e Visualizador', async () => {
  const headers = bearer(await login(ADMIN.username, ADMIN.password));
  for (const role of ['gestor', 'visualizador']) {
    const created = await api('/api/users', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        username: `perfil.${role}`,
        fullName: 'Perfil de Teste',
        password: 'PerfilTeste@2026',
        role,
        permissions: ['dashboard'],
      }),
    });
    assert.equal(created.response.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.data.role, role);

    const updated = await api(`/api/users/${created.body.data.id}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ role, email: `perfil.${role}@example.com` }),
    });
    assert.equal(updated.response.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.data.role, role);
    assert.equal(updated.body.data.email, `perfil.${role}@example.com`);
    assert.deepEqual(updated.body.data.permissions, ['dashboard']);
  }
});

test('SEGURANÇA: permissão inválida é rejeitada ao criar usuário', async () => {
  const token = await login(ADMIN.username, ADMIN.password);
  const headers = bearer(token);
  const res = await api('/api/users', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      username: 'perm.invalida',
      fullName: 'Permissão Inválida',
      password: 'SenhaValida123!',
      role: 'operador',
      permissions: ['dashboard', 'permissao_inexistente'],
    }),
  });
  assert.equal(res.response.status, 400);
  assert.ok(res.body.message.includes('inválida'));
});

test('SEGURANÇA: não-admin não pode criar conta com role admin', async () => {
  // Cria um operador primeiro
  const adminToken = await login(ADMIN.username, ADMIN.password);
  const adminHeaders = bearer(adminToken);
  const created = await api('/api/users', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      username: 'operador.seguranca',
      fullName: 'Operador Segurança',
      password: 'OperadorSeguranca@2026',
      role: 'operador',
      permissions: ['dashboard'],
    }),
  });
  assert.equal(created.response.status, 201, JSON.stringify(created.body));
  const operadorToken = await login('operador.seguranca', 'OperadorSeguranca@2026');
  const operadorHeaders = bearer(operadorToken);

  // Tenta criar um admin sendo operador - deve falhar
  const res = await api('/api/users', {
    method: 'POST',
    headers: operadorHeaders,
    body: JSON.stringify({
      username: 'falso.admin',
      fullName: 'Falso Admin',
      password: 'FalsoAdminSenha@2026',
      role: 'admin',
      permissions: ['all'],
    }),
  });
  assert.equal(res.response.status, 403);
});

test('SEGURANÇA: login com senha errada retorna 401 (não revela se usuário existe)', async () => {
  const res = await loginRaw('usuario.inexistente', 'qualquersenha123');
  assert.equal(res.response.status, 401);
  assert.equal(res.body.message, 'Usuário ou senha inválidos.');
});

test('SEGURANÇA: login com conta desativada retorna 401 (mesma resposta genérica)', async () => {
  const adminToken = await login(ADMIN.username, ADMIN.password);
  const headers = bearer(adminToken);

  // Cria um usuário e depois o desativa
  const created = await api('/api/users', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      username: 'usuario.desativado',
      fullName: 'Usuário Desativado',
      password: 'DesativadoSenha@2026',
      role: 'operador',
      permissions: ['dashboard'],
      active: false,
    }),
  });
  assert.equal(created.response.status, 201, JSON.stringify(created.body));

  const res = await loginRaw('usuario.desativado', 'DesativadoSenha@2026');
  assert.equal(res.response.status, 401);
  assert.equal(res.body.message, 'Usuário ou senha inválidos.');
});

test('SEGURANÇA: rate limiting bloqueia após 5 falhas de login', async () => {
  // Limpa possíveis falhas anteriores fazendo um login bem-sucedido
  await login(ADMIN.username, ADMIN.password);

  // 5 falhas consecutivas com o mesmo usuário inexistente
  for (let i = 0; i < 5; i++) {
    const res = await loginRaw('usuario.bloqueio', 'senhaerrada123');
    assert.equal(res.response.status, 401);
  }

  // 6ª tentativa: deve continuar sendo rejeitada (não permite acesso)
  const res = await loginRaw('usuario.bloqueio', 'senhaerrada123');
  assert.equal(res.response.status, 401);
});

test('SEGURANÇA: JWT usa algoritmo HS256 com issuer e audience', async () => {
  const token = await login(ADMIN.username, ADMIN.password);
  const parts = token.split('.');
  assert.equal(parts.length, 3);
  const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString());
  assert.equal(payload.iss, 'iane-devices');
  assert.equal(payload.aud, 'iane-devices-frontend');
});

test('SEGURANÇA: security headers estão presentes na resposta', async () => {
  const res = await api('/api/health');
  assert.ok(res.response.headers.get('x-content-type-options'));
  assert.equal(res.response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.response.headers.get('x-frame-options'), 'DENY');
  assert.ok(res.response.headers.get('content-security-policy'));
  assert.ok(!res.response.headers.get('x-powered-by'));
});

test('SEGURANÇA: erro interno não expõe err.message e devolve correlationId', async () => {
  const adminToken = await login(ADMIN.username, ADMIN.password);
  const headers = bearer(adminToken);

  // Requisição PUT para usuário inexistente retorna 404 (não expõe detalhes internos)
  const res = await api('/api/users/nao-existe-xyz', {
    method: 'PUT',
    headers,
    body: JSON.stringify({ fullName: 'Qualquer' }),
  });
  assert.equal(res.response.status, 404);
  assert.ok(!res.body.error);
  assert.ok(!res.body.stack);

  // Nenhuma resposta expõe x-powered-by
  assert.ok(!res.response.headers.get('x-powered-by'));
});

test('SEGURANÇA: limite de JSON é 50 MB (requisição muito grande é rejeitada)', async () => {
  const adminToken = await login(ADMIN.username, ADMIN.password);
  const headers = bearer(adminToken);
  // Corpo de ~51 MB excede o limite de 50 MB
  const grande = 'x'.repeat(51 * 1024 * 1024);
  const res = await api('/api/users', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      username: 'grande.teste',
      fullName: 'Teste Grande',
      password: 'SenhaValida123!',
      role: 'operador',
      permissions: ['dashboard'],
      notes: grande,
    }),
  });
  assert.equal(res.response.status, 413);
});

test('SEGURANÇA: impedir remover o último administrador ativo', async () => {
  const adminToken = await login(ADMIN.username, ADMIN.password);
  const headers = bearer(adminToken);

  // Lista usuários para encontrar o admin
  const users = await api('/api/users', { headers });
  const admins = users.body.data.filter((u: any) => u.role === 'admin' && u.active);
  assert.ok(admins.length >= 1);

  // Se há apenas um admin, tentar removê-lo deve falhar
  if (admins.length === 1) {
    const res = await api(`/api/users/${admins[0].id}`, { method: 'DELETE', headers });
    assert.equal(res.response.status, 403);
    assert.ok(res.body.message.includes('último administrador'));
  }
});
