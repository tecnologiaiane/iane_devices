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
    NODE_ENV: 'test', SKIP_VITE: 'true', ALLOW_MEMORY_FALLBACK: 'true',
    DATABASE_URL: '', PORT: '0', BACKUP_DIR: folder,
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
