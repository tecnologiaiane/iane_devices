import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeRustDeskId, ocsTelemetry, ocsTimestamp } from '../src/config/ocsTelemetry';

for (const input of ['2026-12-16 08:30:00', '2026-12-16T08:30:00-03:00', '2026-12-16T11:30:00.1234567Z']) {
  test(`OCS telemetry preserves timestamp and time zone: ${input}`, () => assert.equal(ocsTimestamp(input), input));
}
for (const input of ['', 'not-a-date', '2026-02-30 08:30:00', '2026-12-16 24:01:00', '2026-12-16T08:30:00+99:00', null, 123]) {
  test(`OCS telemetry rejects invalid timestamp: ${input}`, () => assert.equal(ocsTimestamp(input), null));
}
test('OCS Uptime LOG_DATE is boot time, never the last contact or inventory date', () => {
  assert.deepEqual(ocsTelemetry({hardware: {LASTDATE: '2026-12-16 12:00:00', LASTCOME: '2026-12-16 13:00:00'},
    uptime: [{LOG_DATE: '2026-12-10 08:00:00'}, {LOG_DATE: '2026-12-15 09:30:00', DURATION: '1 days, 2 hours, 30 minutes'}]}, false),
  {lastBootAt: '2026-12-15 09:30:00', collectedAt: '2026-12-16 12:00:00'});
  assert.equal(ocsTelemetry({hardware: {LASTDATE: '2026-12-16 12:00:00', LASTCOME: '2026-12-16 13:00:00'}}, false).lastBootAt, null);
});
test('IANE registry collection preserves actual collection timestamp and excludes secrets', () => {
  const computer = {registry: [
    {NAME: 'IANE.LastBootUpTime', REGVALUE: '2026-12-15T09:30:00-03:00'},
    {NAME: 'IANE.CollectedAt', REGVALUE: '2026-12-16T12:00:00-03:00'},
    {NAME: 'IANE.RustDeskID', REGVALUE: '123 456 789'},
    {NAME: 'RustDesk.Password', REGVALUE: 'secret'},
  ]};
  assert.deepEqual(ocsTelemetry(computer, true), {lastBootAt: '2026-12-15T09:30:00-03:00',
    collectedAt: '2026-12-16T12:00:00-03:00', rustdeskId: '123456789'});
  assert.equal('rustdeskId' in ocsTelemetry(computer, false), false);
  assert.equal(JSON.stringify(ocsTelemetry(computer, true)).includes('secret'), false);
});
test('Custom OCS fields are supported but internal row IDs never become RustDesk IDs', () => {
  assert.equal(ocsTelemetry({hardware: {LASTBOOTUPTIME: '2026-12-15 08:00:00'}, rustdesk: [{RUSTDESK_ID: '123456789'}]}, true).rustdeskId, '123456789');
  assert.equal(ocsTelemetry({rustdesk: [{ID: 123456789}]}, true).rustdeskId, null);
  assert.equal(ocsTelemetry({registry: [{NAME: 'IANE.LastBootUpTime', REGVALUE: 'wrong'}], uptime: [{LOG_DATE: '2026-12-15 08:00:00'}]}, false).lastBootAt, '2026-12-15 08:00:00');
});
test('A stale registry snapshot cannot hide a newer boot reported by the Uptime plugin', () => {
  assert.deepEqual(ocsTelemetry({hardware: {LASTDATE: '2026-12-16 12:00:00'}, registry: [
    {NAME: 'IANE.LastBootUpTime', REGVALUE: '2026-12-10T08:00:00-03:00'},
    {NAME: 'IANE.CollectedAt', REGVALUE: '2026-12-10T09:00:00-03:00'},
  ], uptime: [{LOG_DATE: '2026-12-15 08:00:00'}]}, false),
  {lastBootAt: '2026-12-15 08:00:00', collectedAt: '2026-12-16 12:00:00'});
});
for (const input of ['rustdesk://123456789', '123456789?password=secret', '123456789@server', 'javascript:alert(1)', '12345', '', null, 123456789]) {
  test(`RustDesk IDs cannot inject protocol, credentials or parameters: ${input}`, () => assert.equal(normalizeRustDeskId(input), null));
}
test('RustDesk numeric and custom IDs normalize for safe connection links', () => {
  assert.equal(normalizeRustDeskId('123 456 789'), '123456789');
  assert.equal(normalizeRustDeskId('TI-PILOTO_01'), 'TI-PILOTO_01');
});
