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
  const upstream = createServer((req, res) => {
    assert.equal(req.headers.authorization, 'Basic ' + Buffer.from('ocs-user:ocs-password').toString('base64'));
    if (mode === 'unauthorized') {res.writeHead(401).end(); return;}
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/ocsapi/v1/computers?start=0&limit=20') {
      res.end(JSON.stringify({'1': {hardware: {ID: 1, NAME: 'PC-01'}}})); return;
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
    assert.equal((await (await call('/api/ocs/computers')).json())[0].name, 'PC-01');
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
