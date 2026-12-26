import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBilling, expiry, firstDeadline } from '../src/billing.js';
import { createOrders } from '../src/orders.js';
import { createPlannedRotation } from '../src/plannedRotation.js';
import { createMaintenance } from '../src/maintenance.js';
import { loadConfig } from '../src/config.js';
import { main } from '../src/cli.js';
import { HOUR, MINUTE } from '../src/config.js';

const start = Date.parse('2026-12-25T02:15:00Z');
const day = 24 * HOUR;
const vps = { id: '12345', provider: 'zomro', name: 'family-vpn-12345', ip: '192.0.2.1', status: 'active', ours: true,
  pricelist: '7864', paidUntil: start + day, cost: '0.36 EUR / День' };
const replacement = { ...vps, id: '45678', name: 'family-vpn-45678', ip: '192.0.2.2', paidUntil: start + 44 * HOUR };
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'billing-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('оплата: время панели, точные секунды, дата из real_expiredate, Unix и отсутствие достоверного срока', () => {
  assert.equal(expiry({ expiredate: '2026-12-26 04:15' }), start + day);
  assert.equal(expiry({ expiredate: '2026-12-26 04:15', i_expiretime: '04:15:44' }), start + day + 44000);
  assert.equal(expiry({ expiredate: 'Daily charges', real_expiredate: '2026-12-26', i_expiretime: '05:15:00' }, '+03:00'), start + day);
  assert.equal(expiry({ expiredate: '2026-12-26T02:15:00Z' }), start + day);
  assert.equal(expiry({ i_expiretime: String((start + day) / 1000) }), start + day);
  for (const raw of ['2026-02-31 13:15', '2026-12-26 35:65', '2026-12-26', 'Daily charges', '', null]) {
    assert.equal(expiry({ expiredate: raw }), null);
  }
  assert.equal(firstDeadline({}, start), start + day);
  assert.equal(firstDeadline({ paidUntil: start + 2 * day }, start), start + day);
  assert.equal(firstDeadline({ paidUntil: start + 23 * HOUR }, start), start + 23 * HOUR);
});

test('оплата: учёт за 30 дней, повторное обнаружение, продление и сверка только своих списаний', async t => {
  const dir = directory(t);
  const now = () => start + day + MINUTE;
  const billing = createBilling(dir, now);
  billing.record({ ...vps, id: '9' }, { at: now() - 30 * day });
  billing.record(vps, { at: start, price: '0.3564' });
  billing.record(vps, { at: start, price: '0.36' });
  const watch = { rotation: { server: vps }, entries: [], notify: async () => {} };
  await billing.observe({ ...watch, servers: [vps] });
  await billing.observe({ ...watch, servers: [{ ...vps, paidUntil: start + 2 * day }] });
  await billing.observe({ ...watch, servers: [{ ...vps, paidUntil: start + 2 * day }] });
  assert.equal(billing.events(true).length, 2);
  const env = { PORTAL_HOST: 'test.example.org', ZOMRO_USER: 'demo', ZOMRO_PASSWORD: 'secret', DATA_DIR: dir };
  const lines = [], calls = [];
  const fetch = async (_, { body }) => {
    calls.push(body.get('func'));
    assert.equal(body.has('sok'), false);
    const row = { id: '1', item: vps.id, realdate: '2026-12-25', amount: '0.3564 EUR' };
    return Response.json({ doc: { elem: [
      row, row, { ...row, id: '2', item: null, locale_name: `Cloud ${vps.name}` },
      { ...row, id: '3', item: '99', locale_name: vps.name },
      { ...row, id: '4', notpayd: '1.00 EUR' }, { ...row, id: '5', amount: '200 USD' },
      { ...row, id: '6', realdate: '2026-10-25' }
    ] } });
  };
  const run = argv => main(argv, { env, deps: { fetch, now }, out: l => lines.push(l) });
  await run(['costs', '--offline']);
  assert.deepEqual(calls, []);
  await run(['costs']);
  assert.deepEqual(calls, ['expense']);
  assert.match(lines.join('\n'), /заказов 1, замечено продлений 1, оценка по известным ценам 0\.7164 EUR/);
  assert.match(lines.join('\n'), /списаний по этим VPS: 2, сумма 0\.7128 EUR/);
  assert.doesNotMatch(lines.join('\n'), /secret|demo/);
});

function fixture(t) {
  const dataDir = directory(t);
  const config = loadConfig({ DATA_DIR: dataDir, PORTAL_HOST: 'test.example.org', ROTATION_INTERVAL_H: '20' });
  let time = start, requests = 0, polls = 0, vpn = replacement.ip, fail = false, rows = [vps, replacement];
  const now = () => time;
  const state = new Map([['rotation', { lastAt: start, server: replacement, vpnHost: 'vpn.example.org' }]]);
  const orders = createOrders(dataDir, { now });
  const planned = createPlannedRotation({ config, state, orders, storage: new Map(), billing: orders.billing, now });
  const monitor = { status: () => ({ ip: replacement.ip }), probeServer: async () => ({ ok: true, ip: replacement.ip }) };
  const notes = [];
  const clouds = { zomro: {
    servers: async () => { polls++; if (fail) throw Error('DNS'); return rows; },
    remove: async () => { requests++; return true; }
  } };
  const setup = () => createMaintenance({ config, state, orders, planned, monitor, clouds, now, log: {},
    resolve: async host => ({ address: host === config.portalHost ? replacement.ip : vpn }), notify: async line => notes.push(line) });
  return { ...setup(), planned, orders, notes, setup, state, polls: () => polls, requests: () => requests,
    setTime: delta => { time = start + delta; }, servers: list => { rows = list; }, dns: ip => { vpn = ip; }, offline: () => { fail = true; } };
}

test('очередь: после перезапуска подхватываем просроченный переезд Zomro старого формата без ID', async t => {
  const w = fixture(t);
  const server = { ...vps, id: '7447822', name: 'family-vpn-20261224-2056', status: 'building', ip: null,
    paidUntil: Date.parse('2026-12-25T20:56:00Z') };
  w.servers([server, replacement]);
  // Старая версия записывала только имя, хостера и срок уборки. Последний переезд уже другой.
  w.setTime(Date.parse('2026-12-24T20:56:00Z') - start);
  w.orders.track(server.name, { purpose: 'migration', provider: 'zomro', until: Date.parse('2026-12-25T00:46:00Z') });
  await w.tick();
  assert.deepEqual(w.orders.queue(), []);
  w.setTime(day);
  await w.setup().tick();
  const [entry] = w.orders.queue();
  assert.equal(entry?.id, server.id);
  assert.equal(entry.name, server.name);
  assert.equal(entry.status, 'building');
  assert.equal(entry.paidUntil, server.paidUntil);
  assert.equal(entry.foreign, false);
  assert.equal(entry.fromTest, undefined);
  assert.deepEqual(w.orders.list(), [entry]);
  await w.setup().tick();
  assert.equal(w.requests(), 0);
  assert.equal(w.notes.filter(l => /Перенёс в очередь/.test(l)).length, 1);
  w.servers([{ ...server, status: 'active', ip: vps.ip }, replacement]);
  w.setTime(day + 10 * MINUTE);
  await w.tick();
  assert.equal(w.requests(), 1);
  assert.ok(w.orders.queue()[0].deleteRequestedAt);
  w.servers([replacement]);
  w.setTime(day + 11 * MINUTE);
  await w.tick();
  assert.deepEqual(w.orders.list(), []);
});

test('очередь: проверка каждую минуту, deleting остаётся в очереди до исчезновения, даже после перезапуска', async t => {
  const w = fixture(t);
  w.orders.track(vps.name, { ...vps, purpose: 'old', until: start + 23 * HOUR, replacement });
  await w.tick();
  w.setTime(MINUTE);
  await w.tick();
  assert.equal(w.polls(), 1);
  w.setTime(23 * HOUR);
  await w.tick();
  assert.equal(w.requests(), 1);
  assert.equal(w.orders.list().length, 1);
  assert.equal(w.notes.filter(l => /повторного списания/.test(l)).length, 1);
  w.servers([{ ...vps, status: 'deleting' }, replacement]);
  const restarted = w.setup();
  await restarted.tick();
  assert.equal(w.orders.list().length, 1);
  const polls = w.polls();
  w.setTime(23 * HOUR + MINUTE - 1);
  await restarted.tick();
  assert.equal(w.polls(), polls);
  w.setTime(23 * HOUR + MINUTE);
  w.servers([replacement]);
  await restarted.tick();
  assert.equal(w.requests(), 1);
  assert.deepEqual(w.orders.list(), []);
  assert.equal(w.notes.filter(l => /повторного списания/.test(l)).length, 1);
  assert.match(w.notes.at(-1), /Удаление подтверждено/);
});

test('защита от удаления работает при расхождении DNS, для активного VPS и в момент сбоя API', async t => {
  const w = fixture(t);
  w.orders.track(vps.name, { ...vps, purpose: 'old', until: start, replacement });
  w.orders.enqueue(replacement);
  w.dns(vps.ip);
  await w.tick();
  assert.equal(w.requests(), 0);
  assert.equal(await w.canRemove('zomro', replacement), false);
  w.offline();
  w.setTime(23 * HOUR);
  await w.tick();
  assert.equal(w.requests(), 0);
  assert.equal(w.orders.list().length, 2);
  assert.match(w.notes.at(-1), /повторного списания/);
  w.setTime(day);
  await w.tick();
  assert.match(w.notes.at(-1), /срок оплаты достигнут/);
  assert.equal(w.requests(), 0);
});
