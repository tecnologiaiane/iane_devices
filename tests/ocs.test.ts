import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

test('OCS details reuse credentials, select the requested computer and filter response fields', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'iane-ocs-test-'));
  let mode = 'normal';
  let networkFixture: {hardware: {IPADDR: string}; networks?: object[]} | undefined;
  const upstream = createServer((req, res) => {
    assert.equal(req.headers.authorization, 'Basic ' + Buffer.from('ocs-user:ocs-password').toString('base64'));
    if (mode === 'unauthorized') {res.writeHead(401).end(); return;}
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/ocsapi/v1/computers?start=0&limit=20') {
      res.end(JSON.stringify({'1': {hardware: {ID: 1, NAME: 'PC-01', USERID: ' IANE\\usuario ', ...networkFixture?.hardware},
        networks: networkFixture?.networks}})); return;
    }
    if (req.url === '/ocsapi/v1/computer/1/software') {
      if (mode === 'section-failure') {res.writeHead(500).end(); return;}
      res.end(JSON.stringify({'1': {software: [{NAME: 'Resolved from section', VERSION: '2.0', PUBLISHER: 'Publisher'}]}}));
      return;
    }
    assert.equal(req.url, '/ocsapi/v1/computer/1');
    const computer = {
      hardware: {ID: mode === 'wrong-id' ? 2 : 1, NAME: 'PC-01', USERID: 'user', SECRET: 'hidden'},
      bios: [{SMODEL: 'Latitude', SSN: 'SN-01'}],
      networks: [{IPADDRESS: '192.0.2.1', PASSWORD: 'hidden'}],
      software: [{NAME: 'Example', VERSION: '1.0'}],
      privateSection: [{PASSWORD: 'hidden'}],
      uptime: [{LOG_DATE: '2026-12-15 08:30:00', DURATION: '1 days, 0 hours, 0 minutes'}],
      registry: [{NAME: 'IANE.RustDeskID', REGVALUE: '123 456 789'}, {NAME: 'RustDesk.Password', REGVALUE: 'hidden'}],
    };
    if (networkFixture) {
      Object.assign(computer.hardware, networkFixture.hardware);
      Object.assign(computer, {networks: networkFixture.networks});
    }
    if (['dictionary', 'section-needed', 'section-failure'].includes(mode)) {
      Object.assign(computer, {software: [{ID: 1, NAME_ID: 7, VERSION_ID: 8, PUBLISHER_ID: 9}]});
    }
    if (mode === 'dictionary') Object.assign(computer, {'': [{ID: 1, NAME: 'Resolved from dictionary', VERSION: '3.0'}]});
    if (mode === 'lowercase') Object.assign(computer, {software: [{name: 'Lowercase software', version: '4.0', publisher: 'Publisher'}]});
    const payload = JSON.stringify(mode === 'missing' ? null : {'1': computer});
    res.end(mode === 'encoded' ? JSON.stringify(payload) : payload);
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  Object.assign(process.env, {
    NODE_ENV: 'test', SKIP_VITE: 'true', ALLOW_MEMORY_FALLBACK: process.env.OCS_TEST_DATABASE_URL ? 'false' : 'true',
    DATABASE_URL: process.env.OCS_TEST_DATABASE_URL || '', PORT: '0', BACKUP_DIR: folder,
    JWT_SECRET: 'ocs-integration-test-secret-at-least-32-bytes',
    INITIAL_ADMIN_USER: 'admin', INITIAL_ADMIN_PASSWORD: 'test-password',
  });
  const { startServer } = await import('../server');
  const app = await startServer();
  const base = 'http://127.0.0.1:' + (app.address() as AddressInfo).port;
  let token = '';
  async function call(url: string, method = 'GET', body?: object, authenticated = true) {
    return fetch(base + url, {
      method, headers: {'Content-Type': 'application/json', ...(authenticated ? {Authorization: 'Bearer ' + token} : {})},
      body: body ? JSON.stringify(body) : undefined,
    });
  }
  try {
    if (process.env.OCS_TEST_DATABASE_URL) {
      let ready = false;
      for (let attempt = 0; attempt < 50; attempt++) {
        ready = (await (await call('/api/health', 'GET', undefined, false)).json()).database === 'connected';
        if (ready) break;
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      assert.ok(ready, 'PostgreSQL migration must finish before testing persistence');
      if (process.env.OCS_TEST_EXPECT_LIMITED_ROLE === 'true') {
        const {default: pg} = await import('pg');
        const applicationPool = new pg.Pool({connectionString: process.env.OCS_TEST_DATABASE_URL});
        try {
          const {rows: [permissions]} = await applicationPool.query(`SELECT
            has_table_privilege(current_user, 'public.computer_maintenances', 'SELECT') AS can_read,
            has_table_privilege(current_user, 'public.computer_maintenances', 'INSERT') AS can_insert,
            has_table_privilege(current_user, 'public.computer_maintenances', 'UPDATE') AS can_update,
            has_table_privilege(current_user, 'public.computer_maintenances', 'DELETE') AS can_delete,
            has_table_privilege(current_user, 'public.computer_maintenances', 'TRUNCATE') AS can_truncate,
            has_schema_privilege(current_user, 'public', 'CREATE') AS can_create,
            (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS is_superuser`);
          assert.deepEqual(permissions, {can_read: true, can_insert: true, can_update: false,
            can_delete: false, can_truncate: false, can_create: false, is_superuser: false});
          const {rows: [remotePermissions]} = await applicationPool.query(`SELECT
            has_table_privilege(current_user, 'public.computer_remote_access', 'SELECT') AS can_read,
            has_table_privilege(current_user, 'public.computer_remote_access', 'INSERT') AS can_insert,
            has_table_privilege(current_user, 'public.computer_remote_access', 'UPDATE') AS can_update,
            has_table_privilege(current_user, 'public.computer_remote_access', 'DELETE') AS can_delete`);
          assert.deepEqual(remotePermissions, {can_read: true, can_insert: true, can_update: true, can_delete: false});
        } finally { await applicationPool.end(); }
      }
    }
    const login = await call('/api/auth/login', 'POST', {username: 'admin', password: 'test-password'});
    token = (await login.json()).token;
    assert.equal((await call('/api/settings/ocs', 'PUT', {
      url: 'http://127.0.0.1:' + (upstream.address() as AddressInfo).port + '/ocsapi/v1',
      username: 'ocs-user', password: 'ocs-password',
    })).status, 200);
    assert.equal((await call('/api/ocs/computers/1', 'GET', undefined, false)).status, 401);
    assert.equal((await call('/api/ocs/computers/invalid')).status, 400);
    const response = await call('/api/ocs/computers/1');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const data = await response.json();
    assert.equal(data.id, '1');
    assert.equal(data.sections.hardware[0].NAME, 'PC-01');
    assert.equal(data.sections.bios[0].SSN, 'SN-01');
    assert.equal(data.sections.softwares[0].NAME, 'Example');
    assert.equal(data.telemetry.lastBootAt, '2026-12-15 08:30:00');
    assert.equal(data.telemetry.rustdeskId, '123456789');
    assert.deepEqual(data.sections.memories, []);
    assert.equal(JSON.stringify(data).includes('hidden'), false);
    assert.equal(data.sections.privateSection, undefined);
    const summary = (await (await call('/api/ocs/computers')).json())[0];
    assert.equal(summary.name, 'PC-01');
    assert.equal(summary.user, 'IANE\\usuario');
    assert.equal(summary.id, '1');
    const wifi = {DESCRIPTION: 'Intel(R) Wireless-AC 9462', IPADDRESS: '10.0.100.78',
      IPGATEWAY: '10.0.100.1', STATUS: 'Up'};
    const hyperV = {DESCRIPTION: 'Hyper-V Virtual Ethernet Adapter', IPADDRESS: '192.168.112.1',
      IPGATEWAY: '192.168.112.254', STATUS: 'Up'};
    const ipCases = [
      {label: 'Hyper-V before physical Wi-Fi', networks: [hyperV, wifi], expected: wifi.IPADDRESS},
      {label: 'adapter order does not change the IP', networks: [wifi, hyperV], expected: wifi.IPADDRESS},
      {label: 'physical with gateway wins over another active physical', networks: [
        {DESCRIPTION: 'Intel Ethernet', IPADDRESS: '10.20.0.10', STATUS: 'Up'}, wifi,
      ], expected: wifi.IPADDRESS},
      {label: 'disconnected physical is ignored', networks: [
        {...wifi, STATUS: 'Disconnected'}, {DESCRIPTION: 'Realtek Ethernet', IPADDRESS: '10.0.0.30', STATUS: 'Up'},
      ], expected: '10.0.0.30'},
      {label: 'invalid, loopback and APIPA addresses are ignored', networks: [
        {DESCRIPTION: 'Intel Ethernet', IPADDRESS: '999.1.1.1,127.0.0.1,169.254.5.1,0.0.0.0,224.0.0.1'}, wifi,
      ], expected: wifi.IPADDRESS},
      {label: 'unknown status is supported', networks: [{...wifi, STATUS: undefined}], expected: wifi.IPADDRESS},
      {label: 'equal physical candidates preserve reported IP', networks: [wifi,
        {...wifi, DESCRIPTION: 'Realtek Ethernet', IPADDRESS: '192.168.112.1'},
      ], expected: '192.168.112.1'},
      {label: 'VPN and virtual interfaces do not become primary', networks: [hyperV,
        {...wifi, DESCRIPTION: 'WireGuard Tunnel'}, {...wifi, DESCRIPTION: 'VMware Virtual Ethernet Adapter'},
      ], expected: undefined},
      {label: 'empty network section preserves old inventories', networks: [], expected: '192.168.112.1'},
      {label: 'missing network section preserves old inventories', networks: undefined, expected: '192.168.112.1'},
    ];
    for (const fixture of ipCases) {
      networkFixture = {hardware: {IPADDR: '192.168.112.1'}, networks: fixture.networks};
      const list = await (await call('/api/ocs/computers')).json();
      const detail = await (await call('/api/ocs/computers/1')).json();
      assert.equal(list[0].ip, fixture.expected, fixture.label + ' (list)');
      assert.equal(detail.sections.hardware[0].IPADDR, fixture.expected ?? null, fixture.label + ' (detail)');
      assert.equal(detail.sections.networks.length, fixture.networks?.length ?? 0, 'All interfaces remain in network details');
    }
    networkFixture = undefined;
    const maintenanceUrl = '/api/computers/1/maintenances';
    const remoteUrl = '/api/computers/1/rustdesk';
    assert.equal((await call(remoteUrl, 'GET', undefined, false)).status, 401);
    assert.equal((await call(remoteUrl, 'PUT', {rustdeskId: '987654321'}, false)).status, 401);
    assert.deepEqual(await (await call(remoteUrl)).json(), {rustdeskId: ''});
    assert.equal((await call(remoteUrl, 'PUT', {rustdeskId: 'rustdesk://123456789?password=x'})).status, 400);
    const remoteSave = await call(remoteUrl, 'PUT', {rustdeskId: '987 654 321', updatedBy: 'forged-user'});
    assert.equal(remoteSave.status, 200);
    const linkedRemote = await remoteSave.json();
    assert.equal(linkedRemote.rustdeskId, '987654321');
    assert.notEqual(linkedRemote.updatedBy, 'forged-user');
    assert.equal((await (await call(remoteUrl)).json()).rustdeskId, '987654321');
    assert.deepEqual(await (await call('/api/computers/2/rustdesk')).json(), {rustdeskId: ''});
    assert.equal((await call(remoteUrl, 'PUT', {rustdeskId: '111222333'})).status, 200);
    assert.equal((await (await call(remoteUrl)).json()).rustdeskId, '111222333');
    assert.equal((await call(remoteUrl, 'PUT', {rustdeskId: ''})).status, 200);
    assert.equal((await (await call(remoteUrl)).json()).rustdeskId, '');
    await call(remoteUrl, 'PUT', {rustdeskId: '987654321'});
    const maintenance = {performedOn: '2026-06-16', technician: ' Técnico de teste ',
      service: ' Limpeza interna e verificação de disco ', nextMaintenanceOn: '2026-12-16'};
    assert.equal((await call(maintenanceUrl, 'GET', undefined, false)).status, 401);
    assert.equal((await call(maintenanceUrl, 'POST', maintenance, false)).status, 401);
    assert.equal((await call('/api/computers/invalid/maintenances')).status, 400);
    assert.deepEqual(await (await call(maintenanceUrl)).json(), []);
    for (const invalid of [
      {...maintenance, performedOn: '2026-02-30'}, {...maintenance, performedOn: 'not-a-date'},
      {...maintenance, nextMaintenanceOn: '2025-12-01'}, {...maintenance, nextMaintenanceOn: ''},
      {...maintenance, technician: ' '}, {...maintenance, technician: 'x'.repeat(151)},
      {...maintenance, service: ' '}, {...maintenance, service: 'x'.repeat(5001)},
    ]) assert.equal((await call(maintenanceUrl, 'POST', invalid)).status, 400);
    const created = await call(maintenanceUrl, 'POST', {...maintenance, createdBy: 'forged-user', computerId: '2'});
    assert.equal(created.status, 201);
    const createdMaintenance = await created.json();
    assert.equal(createdMaintenance.computerId, '1');
    assert.equal(createdMaintenance.technician, 'Técnico de teste');
    assert.equal(createdMaintenance.service, 'Limpeza interna e verificação de disco');
    assert.notEqual(createdMaintenance.createdBy, 'forged-user');
    const history = await call(maintenanceUrl);
    assert.equal(history.headers.get('cache-control'), 'no-store');
    assert.equal((await history.json())[0].id, createdMaintenance.id);
    assert.deepEqual(await (await call('/api/computers/2/maintenances')).json(), []);
    assert.equal((await call(maintenanceUrl, 'POST', {...maintenance, performedOn: '2026-01-01'})).status, 201);
    assert.equal((await (await call(maintenanceUrl)).json())[0].performedOn, maintenance.performedOn);
    // Consultar o histórico não depende da disponibilidade do OCS.
    mode = 'unauthorized';
    assert.equal((await (await call(remoteUrl)).json()).rustdeskId, '987654321');
    assert.equal((await call(remoteUrl, 'PUT', {rustdeskId: '111222333'})).status, 502);
    assert.equal((await (await call(maintenanceUrl)).json()).length, 2);
    assert.equal((await call(maintenanceUrl, 'POST', maintenance)).status, 502);
    assert.equal((await (await call(maintenanceUrl)).json()).length, 2);
    mode = 'missing';
    assert.equal((await call(maintenanceUrl, 'POST', maintenance)).status, 404);
    mode = 'wrong-id';
    assert.equal((await call(maintenanceUrl, 'POST', maintenance)).status, 502);
    mode = 'normal';
    // Um servidor OCS diferente não deve herdar o histórico de um ID igual.
    const ocsBase = 'http://127.0.0.1:' + (upstream.address() as AddressInfo).port;
    await call('/api/settings/ocs', 'PUT', {url: ocsBase + '/another-api', username: 'ocs-user', password: 'ocs-password'});
    assert.deepEqual(await (await call(maintenanceUrl)).json(), []);
    assert.deepEqual(await (await call(remoteUrl)).json(), {rustdeskId: ''});
    await call('/api/settings/ocs', 'PUT', {url: ocsBase + '/ocsapi/v1/', username: 'ocs-user', password: 'ocs-password'});
    assert.equal((await (await call(maintenanceUrl)).json()).length, 2);
    const adminToken = token;
    for (const [name, permissions, readStatus] of [
      ['reader', ['dispositivos'], 200], ['other-module', ['dashboard'], 403],
    ] as const) {
      const username = 'maintenance-' + name + '-' + Date.now();
      assert.equal((await call('/api/users', 'POST', {username, fullName: name, password: 'Maintenance@2026', role: 'operador', permissions})).status, 201);
      token = (await (await call('/api/auth/login', 'POST', {username, password: 'Maintenance@2026'})).json()).token;
      assert.equal((await call(maintenanceUrl)).status, readStatus);
      assert.equal((await call(maintenanceUrl, 'POST', maintenance)).status, 403);
      assert.equal((await call(remoteUrl)).status, 403);
      assert.equal((await call(remoteUrl, 'PUT', {rustdeskId: '111222333'})).status, 403);
      assert.equal('rustdeskId' in (await (await call('/api/ocs/computers/1')).json()).telemetry, false);
      token = adminToken;
    }
    const audits = await (await call('/api/audit-logs')).json();
    assert.ok(audits.data.some((audit: any) => audit.action === 'MANUTENÇÃO PREVENTIVA' && audit.entityId === '1'));
    if (process.env.OCS_TEST_DATABASE_URL) {
      const backup = await call('/api/backup', 'POST', {});
      assert.equal(backup.status, 201);
      const {data: backupInfo} = await backup.json();
      const snapshot = await (await call('/api/backup/' + backupInfo.fileName)).json();
      assert.ok(snapshot.tables.computer_maintenances.some((record: any) => record.id === createdMaintenance.id));
      assert.ok(snapshot.tables.computer_remote_access.some((record: any) => record.rustdesk_id === '987654321'));
    }
    mode = 'dictionary';
    assert.equal((await (await call('/api/ocs/computers/1')).json()).sections.softwares[0].NAME, 'Resolved from dictionary');
    mode = 'section-needed';
    assert.equal((await (await call('/api/ocs/computers/1')).json()).sections.softwares[0].NAME, 'Resolved from section');
    mode = 'lowercase';
    assert.equal((await (await call('/api/ocs/computers/1')).json()).sections.softwares[0].NAME, 'Lowercase software');
    mode = 'section-failure';
    const partial = await (await call('/api/ocs/computers/1')).json();
    assert.equal(partial.sections.bios[0].SSN, 'SN-01');
    assert.ok(partial.softwareWarning);
    mode = 'encoded';
    assert.equal((await call('/api/ocs/computers/1')).status, 200);
    mode = 'missing';
    assert.equal((await call('/api/ocs/computers/1')).status, 404);
    mode = 'wrong-id';
    assert.equal((await call('/api/ocs/computers/1')).status, 502);
    mode = 'unauthorized';
    assert.equal((await call('/api/ocs/computers/1')).status, 502);
  } finally {
    await new Promise<void>(resolve => app.close(() => resolve()));
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    await rm(folder, {recursive: true, force: true});
  }
});
