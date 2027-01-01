import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { createState } from '../src/state.js';
import { ensureKeys } from '../src/keys.js';
import { createOrders } from '../src/orders.js';
import { createMigration } from '../src/migrate.js';
import { createMigrationLog } from '../src/migrationLog.js';
import { createTariffStats } from '../src/tariffStats.js';
import { createCloud } from '../src/cloud.js';
import { createCancel } from '../src/cancel.js';
import { createPlannedRotation, rotationKey } from '../src/plannedRotation.js';
import { createEmergency } from '../src/emergency.js';
import { run as realRun } from '../src/run.js';
import { createTar } from '../../server/src/tar.js';

// Переезд (migrate.js): настоящие ключи age и перешифровка; Zomro, серверы и ssh — поддельные.

const HAS_TOOLS = ['age', 'age-keygen', 'ssh-keygen'].every((t) => spawnSync(t, ['--version']).error?.code !== 'ENOENT');
const OLD_IP = '45.91.201.169';
const NEW_IP = '203.0.113.9';
let dir;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'dispatcher-migrate-'));
});
after(() => rmSync(dir, { recursive: true, force: true }));

const seal = (recipient, data) => {
  const res = spawnSync('age', ['-r', recipient], { input: data });
  assert.equal(res.status, 0);
  return res.stdout;
};
let keyNo = 0;
const open = (keyText, data) => {
  const file = join(dir, `key-${(keyNo += 1)}.txt`);
  writeFileSync(file, keyText, { mode: 0o600 });
  return spawnSync('age', ['-d', '-i', file], { input: data });
};

// ssh(script) — подмена ответа ssh на новом сервере (вернуть undefined — обычный ответ)
// soldout — тарифы, которые нельзя заказать (у облака появляются tariffs и check)
async function world(name, { oldOurs = false, probe = 'up', freeze = 'direct', failAt = null, ssh = null, soldout = null, fakeAge = false, vpnSynced = true } = {}) {
  const dataDir = join(dir, name);
  const config = loadConfig({ PORTAL_HOST: 'proxyizi.duckdns.org', DATA_DIR: dataDir, ZOMRO_USER: 'u@example.com', ZOMRO_PASSWORD: 'p' });
  mkdirSync(dataDir);
  const keys = fakeAge ? { ageFile: 'fixture', sshFile: 'fixture', sshPublic: 'ssh-ed25519 fixture' } : await ensureKeys(dataDir);
  const state = createState(dataDir);
  const plannedState = createState(dataDir, 'planned-rotation.json');
  let clock = Date.UTC(2026, 10, 14, 9, 0);
  const now = () => clock;
  const wait = async (ms) => { clock += ms; };
  const orders = createOrders(dataDir, { now });

  // бэкапы на диспетчере: последний часовой и финальный при заморозке
  const plainLatest = gzipSync(createTar([{ name: 'env', data: 'PORTAL_HOST=proxyizi.duckdns.org\n' }, { name: 'amnezia.json', data: '{}' }, { name: 'portal.sqlite', data: 'latest' }]));
  const plainFinal = gzipSync(createTar([{ name: 'env', data: 'X=1\n' }, { name: 'amnezia.json', data: '{}' }, { name: 'portal.sqlite', data: 'final' }]));
  const latestFile = join(dataDir, 'latest.age');
  const archive = (data) => fakeAge ? data : seal(keys.recipient, data);
  writeFileSync(latestFile, archive(plainLatest));
  writeFileSync(join(dataDir, 'final.age'), archive(plainFinal));
  writeFileSync(join(dataDir, 'caddy.age'), archive(Buffer.from('CADDY-CERTS')));

  const log = { orders: [], notes: [], root: [], removed: [], freezes: [], unfreezes: [], trusted: 0, out: [] };
  let namesMoved = false;
  const oldServer = { id: '7269056', name: oldOurs ? 'family-vpn-20261111-0100' : 'vless-2', ip: OLD_IP, status: 'active', ours: oldOurs };
  let ordered = null;
  const cloud = {
    servers: async () => [oldServer, ...(ordered ? [{ id: '7300001', name: ordered.name, ip: NEW_IP, status: 'active', ours: true }] : [])],
    balance: async () => ({ amount: 3.2, currency: 'EUR' }),
    order: async (options = {}, beforeSubmit) => {
      beforeSubmit?.(options.name, { pricelist: options.pricelist ?? config.zomro.pricelist, datacenter: config.zomro.datacenter });
      log.orders.push(options);
      ordered = { name: 'family-vpn-20261114-0900', password: 'RootPassw0rdFromOrder123' };
      if (failAt === 'order') throw new Error('ответ хостера потерян');
      if (failAt === 'rejected') throw Object.assign(new Error('нет мест'), { rejected: true });
      return ordered;
    },
    waitFor: async (n, { onFound }) => {
      if (failAt === 'unconfirmed') throw Object.assign(new Error('заказ не найден'), { unconfirmed: true });
      onFound?.({ id: '7300001', status: 'building' });
      if (failAt === 'build') throw new Error(`Сервер ${n} не стал активным за 90 мин`);
      return { id: '7300001', name: n, ip: NEW_IP, status: 'active', ours: true };
    },
    removeWhenReady: async (id) => { log.removed.push(id); return true; }
  };
  if (soldout) {
    const T = (pricelist, perDay) => ({ provider: 'zomro', datacenter: config.zomro.datacenter, datacenterName: 'Netherlands-3', pricelist, name: `T${pricelist}`, price: `${perDay} EUR за день`, perDay });
    cloud.tariffs = async () => [T(config.zomro.pricelist, 0.36), T('8100', 0.4), T('7920', 0.31)];
    cloud.check = async ({ list }) => list.map((t) => (soldout.includes(t.pricelist) ? { ...t, can: false, reason: 'распродан' } : { ...t, can: true, os: { id: `os-${t.pricelist}` } }));
  }
  const backups = {
    latest: () => ({ file: latestFile, size: 1 }),
    freeze: async (options) => {
      log.freezes.push(options);
      const via = options.proxy ? 'proxy' : 'direct';
      if (freeze === 'none' || (freeze === 'proxy' && via === 'direct')) throw new Error('нет связи с сервером по SSH');
      return { backup: join(dataDir, 'final.age'), caddy: join(dataDir, 'caddy.age') };
    },
    unfreeze: async (options) => { log.unfreezes.push(options); return true; },
    trustHost: async () => { log.trusted += 1; return true; },
    pull: async () => ({ ok: true })
  };
  const monitor = {
    probeServer: async () => (namesMoved ? { ok: true, ip: NEW_IP } : probe === 'up' ? { ok: true, ip: OLD_IP } : { ok: false, ip: OLD_IP, reason: 'портал не отвечает (ETIMEDOUT)' })
  };
  const run = async (command, args, options = {}) => {
    if (fakeAge && command === 'age-keygen') return { code: 0, stdout: Buffer.from(args.length ? 'age1fixture' : 'AGE-SECRET-KEY-1FIXTURE'), stderr: '' };
    if (fakeAge && command === 'age') return { code: 0, stdout: options.input, stderr: '' };
    if (command !== 'sshpass') return realRun(command, args, options);
    const script = args.at(-1);
    log.root.push({ args, script, input: options.input ? Buffer.from(options.input) : null, password: options.env?.SSHPASS });
    const forced = ssh?.(script);
    if (forced?.code === 0 && /restore\.sh --finish/.test(script)) namesMoved = true;
    if (forced) return forced;
    if (/restore\.sh --prepare/.test(script)) {
      if (failAt === 'prepare') return { code: 1, stdout: Buffer.from('▶ 4/7 AmneziaWG\n'), stderr: '✗ Остановка на шаге «4/7 AmneziaWG»' };
      return { code: 0, stdout: Buffer.from('▶ 1/7 Программы\n  ✓ Docker version 27\nСервер подготовлен.\n'), stderr: '' };
    }
    if (/restore\.sh --finish/.test(script)) {
      if (failAt === 'finish5') {
        return {
          code: 1,
          stdout: Buffer.from('▶ 5/7 Портал с прежними настройками и базой\n'),
          stderr: [
            'Error response from daemon: failed to set up container networking: network family-vpn_default not found',
            '    Контейнеры:',
            '      amnezia-api: Up 5 minutes',
            '    Журнал portal:',
            ...Array.from({ length: 15 }, (_, i) => `      строка журнала ${i + 1}`),
            '✗ Остановка на шаге «5/7 Портал с прежними настройками и базой»: не выполнилась команда «docker compose up -d amnezia-api portal» (код 1).',
            '  Причина — в сообщениях выше. Скрипт можно запустить снова с тем же файлом бэкапа.'
          ].join('\n')
        };
      }
      if (failAt === 'finish6') return { code: 1, stdout: Buffer.alloc(0), stderr: '✗ Остановка на шаге «6/7 Прежние ключи сервера VPN»' };
      namesMoved = true;
      if (failAt === 'finish7') return { code: 1, stdout: Buffer.alloc(0), stderr: '✗ Остановка на шаге «7/7 Имена DuckDNS и HTTPS»: Bind for 0.0.0.0:443 failed' };
      return { code: 0, stdout: Buffer.from('▶ 7/7 Имена DuckDNS и HTTPS\nDNS_NAMES proxyizi.duckdns.org vpn-fixture.duckdns.org\n  ✓ Имена ведут сюда\n'), stderr: '' };
    }
    return { code: 0, stdout: Buffer.from(/git -C/.test(script) ? 'abc1234 последний коммит\n' : ''), stderr: '' };
  };
  const lookup = async (host) => ({ address: namesMoved && (host === config.portalHost || vpnSynced) ? NEW_IP : OLD_IP });
  const createWorker = (overrides = {}) => createMigration({ config, keys, state, plannedState, clouds: { zomro: cloud }, backups, monitor, orders, notify: async (t) => log.notes.push(t), run, lookup, now, wait, tcp: async () => true, out: (l) => log.out.push(l), ...overrides });
  return { config, keys, state, plannedState, orders, log, migration: createWorker(), createWorker, dataDir, plainLatest, plainFinal, now, wait };
}

// загрузки на новый сервер по порядку: имя файла → содержимое
const uploads = (log) => log.root.filter((c) => /cat > \/root\/family-vpn-migrate\//.test(c.script)).map((c) => [c.script.match(/family-vpn-migrate\/([\w.]+) && chmod/)[1], c.input]);

async function scheduled(name, options = {}) {
  const w = await world(name, { ...options, fakeAge: true, oldOurs: true });
  if (options.warm) {
    w.config.rotation.intervalHours = 20;
    w.config.rotation.overlapHours = 1;
    w.config.emergency.afterMin = 15;
  }
  const at = w.now() + w.config.rotation.overlapHours * 3600000;
  const anchor = w.now();
  w.state.set('startedAt', anchor);
  w.plannedState.set('job', { at, anchor, key: rotationKey(w.config, w.state), phase: 'preparing' });
  const runStage = (stage) => w.createWorker().migrate({ automatic: true, reason: 'по расписанию', planned: { stage, at } });
  await runStage('prepare');
  const finish = async () => {
    const prepared = w.plannedState.get('job');
    await w.wait(at - w.now());
    w.plannedState.set('job', { ...prepared, phase: 'finishing' });
    return runStage('finish');
  };
  return { ...w, at, finish };
}

function history(w) {
  const dir = join(w.dataDir, 'migration', 'history');
  const files = readdirSync(dir);
  assert.equal(files.length, 1);
  return readFileSync(join(dir, files[0]), 'utf8');
}

test('история: при аварийном переезде остаются полный вывод до удаления VPS и результат отката', async () => {
  const w = await world('history-rollback', { fakeAge: true, failAt: 'finish5' });
  await assert.rejects(w.migration.migrate({ reason: 'аварийный', automatic: true }), /5\/7/);
  const log = history(w);
  assert.match(log, /Переезд аварийный/);
  assert.match(log, /Сервер подготовлен\.[\s\S]*SSH stderr[\s\S]*строка журнала 1\n[\s\S]*строка журнала 15\n/);
  assert.match(log, /Старый сервер разморожен[\s\S]*Новый сервер .* удалён/);
  assert.equal(readFileSync(join(w.dataDir, 'migration', 'last-failure.log'), 'utf8'), log);
  writeFileSync(join(w.dataDir, 'migration.lock'), '{}');
  await assert.rejects(w.createWorker().migrate(), /уже идёт/);
  assert.equal(history(w), log);
  assert.equal(readFileSync(join(w.dataDir, 'migrate.log'), 'utf8'), log);
});

test('расписание: отдельная подготовка, затем перенос на тот же VPS после ожидания', async () => {
  const w = await scheduled('scheduled-ready');
  const job = w.plannedState.get('job');
  assert.equal(job.phase, 'prepared');
  assert.equal(job.server.id, '7300001');
  assert.equal(job.server.password, undefined);
  assert.equal(w.log.freezes.length, 0);
  assert.equal(w.state.get('rotation'), null);
  assert.equal(existsSync(join(w.dataDir, 'migration.lock')), false);
  const result = await w.finish();
  assert.equal(result.reachable, true);
  assert.equal(w.log.orders.length, 1);
  assert.equal(w.log.freezes.length, 1);
  assert.equal(w.plannedState.get('job').phase, 'done');
  const log = history(w);
  assert.match(log, /по расписанию — подготовка[\s\S]*Docker version 27[\s\S]*Сервер подготовлен\./);
  assert.match(log, /по расписанию — переключение[\s\S]*DNS_NAMES proxyizi.duckdns.org[\s\S]*Переезд по расписанию закончен/);
  assert.doesNotMatch(log, /RootPassw0rdFromOrder123|AGE-SECRET|CADDY-CERTS/);
  assert.equal(w.state.get('rotation').server.id, '7300001');
  assert.deepEqual(w.orders.list().map(({ id, purpose }) => [id, purpose]), [['7269056', 'old']]);
});

test('расписание: при потерянном ответе хостера запись заказа сохраняется для уборки', async () => {
  const w = await world('scheduled-order-failure', { fakeAge: true, failAt: 'order' });
  const at = w.now() + 20 * 3600000;
  w.state.set('startedAt', w.now());
  w.plannedState.set('job', { at, key: rotationKey(w.config, w.state), phase: 'preparing' });
  await assert.rejects(w.createWorker().migrate({ automatic: true, planned: { stage: 'prepare', at } }), /итог заказа.*неизвестен/);
  assert.equal(w.log.orders.length, 1);
  assert.equal(w.log.freezes.length, 0);
  assert.equal(w.orders.list()[0].name, w.log.orders[0].name);
  assert.equal(w.plannedState.get('job').phase, 'failed');
});

test('переезд: при неизвестном результате повторный запуск не создаёт второй оплаченный VPS', async () => {
  for (const automatic of [false, true]) {
    const w = await world(`unknown-${automatic}`, { fakeAge: true, failAt: automatic ? 'order' : 'unconfirmed' });
    await assert.rejects(w.createWorker().migrate({ automatic }), /итог заказа.*неизвестен/);
    assert.equal(w.orders.list()[0].purpose, 'pending');
    assert.ok(!JSON.stringify(w.orders.list()).includes('RootPassw0rd'));
    await assert.rejects(w.createWorker().migrate({ automatic }), /Повторный заказ остановлен/);
    assert.equal(w.log.orders.length, 1);
    assert.equal(w.log.freezes.length, 0);
    assert.deepEqual(w.log.removed, []);
  }
  const rejected = await world('order-refused', { fakeAge: true, failAt: 'rejected' });
  await assert.rejects(rejected.createWorker().migrate(), /нет мест/);
  assert.deepEqual(rejected.orders.list(), []);
});

// 26.12: после подготовки из РФ пропал старый портал. В 17:59, за 20 минут
// до смены, отдельный аварийный заказ занял диспетчер до 18:21.
test('20h: при аварии до слота переключает готовый VPS через него же, без второго заказа', async () => {
  const w = await scheduled('outage-prepared', { freeze: 'proxy', warm: true });
  const planned = w.plannedState.get('job');
  await w.wait(w.at - 20 * 60000 - w.now());
  const down = { status: 'down', since: w.now() - 15 * 60000, ip: OLD_IP };
  w.state.set('monitor', down);
  let probes = 0, finished, bought = 0;
  const monitor = { selfOnline: async () => true, probeServer: async () => ++probes === 1
    ? { ok: false, ip: OLD_IP, reason: 'таймаут' } : { ok: true, ip: NEW_IP } };
  const common = { config: w.config, state: w.state, now: w.now, notify: async () => {} };
  const scheduler = createPlannedRotation({ ...common, storage: w.plannedState, orders: w.orders,
    start: args => { finished = w.createWorker({ monitor }).migrate({ automatic: true, planned: args }); return finished; } });
  const emergency = createEmergency({ ...common, start: () => { bought++; } });
  if (!await scheduler.tick(down)) await emergency.tick(down);
  assert.equal(bought, 0);
  assert.equal((await finished).ok, true);
  assert.ok(w.now() < w.at);
  assert.equal(w.log.orders.length, 1);
  assert.equal(w.log.freezes.length, 2);
  assert.match(w.log.freezes[1].proxy, /HostKeyAlias=nomad-zomro-7300001/);
  assert.match(w.log.freezes[1].proxy, /StrictHostKeyChecking=yes/);
  assert.equal(w.plannedState.get('job').phase, 'done');
  assert.equal(w.state.get('rotation').server.id, planned.server.id);
  assert.equal(w.state.get('migration').orderNumber, 1);
  assert.equal(w.state.get('emergency').outage, down.since);
  assert.equal((await emergency.tick(down)).action, 'retry-later');
  assert.match(history(w), /досрочный по расписанию[\s\S]*без нового заказа[\s\S]*через новый сервер/);
  assert.deepEqual(uploads(w.log).at(-3)[1], w.plainFinal);
});

test('готовый VPS: блокирует отдельную аварийную покупку, при восстановлении связи до срока ждёт план', async () => {
  const w = await scheduled('outage-recovered', { warm: true });
  assert.equal((await w.createWorker().migrate({ automatic: true })).ok, false);
  const since = w.now() - 15 * 60000;
  w.state.set('monitor', { status: 'down', since });
  w.plannedState.set('job', { ...w.plannedState.get('job'), phase: 'finishing', outageSince: since });
  const r = await w.createWorker().migrate({ automatic: true, planned: { stage: 'finish', at: w.at } });
  assert.equal(r.prepared, true);
  assert.equal(w.plannedState.get('job').phase, 'prepared');
  assert.equal(w.log.freezes.length, 0);
  assert.equal((await w.finish()).ok, true);
  assert.equal(w.log.orders.length, 1);
});

test('готовый VPS: нет связи диспетчера — ждёт, смена IP до заморозки — оба VPS сохранены', async () => {
  const w = await scheduled('outage-wrong-ip', { warm: true });
  await w.wait(w.at - w.now());
  const finish = async (probe, online) => {
    w.plannedState.set('job', { ...w.plannedState.get('job'), phase: 'finishing' });
    const monitor = { selfOnline: async () => online, probeServer: async () => probe };
    return w.createWorker({ monitor }).migrate({ automatic: true, planned: { stage: 'finish', at: w.at } });
  };
  assert.equal((await finish({ ip: OLD_IP, ok: false }, false)).prepared, true);
  assert.equal((await finish({ ip: null, ok: false }, true)).prepared, true);
  await assert.rejects(finish({ ip: NEW_IP, ok: false }, true), /адрес исходного портала/);
  assert.equal(w.plannedState.get('job').phase, 'needs-check');
  assert.deepEqual(w.log.freezes, []);
  assert.deepEqual(w.log.removed, []);
  assert.equal(w.log.orders.length, 1);
});

test('SSH нового VPS: ключ закрепляется за ID, конфликт прекращает попытки без сброса доверия', async () => {
  const w = await world('different-host-key', { fakeAge: true, ssh: script => /cloud-init/.test(script)
    ? { code: 255, stdout: Buffer.alloc(0), stderr: 'Host key verification failed.' } : undefined });
  await assert.rejects(w.migration.migrate(), /проверка ключа SSH не пройдена/);
  assert.equal(w.log.root.length, 1);
  assert.ok(w.log.root[0].args.includes('HostKeyAlias=nomad-zomro-7300001'));
  assert.ok(w.log.root[0].args.includes('StrictHostKeyChecking=accept-new'));
  assert.equal(w.log.freezes.length, 0);
  assert.equal(w.log.orders.length, 1);
});

test('при блокировке из РФ не подменяет финальный архив часовым и сохраняет старую привязку SSH подготовленного VPS', async () => {
  const w = await scheduled('outage-no-final', { warm: true, freeze: 'none' });
  const job = w.plannedState.get('job');
  const file = join(w.dataDir, 'servers', `${job.server.name}.json`);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  delete saved.sshById; // VPS подготовлен предыдущей версией диспетчера.
  writeFileSync(file, JSON.stringify(saved));
  await w.wait(w.at - w.now());
  w.plannedState.set('job', { ...job, phase: 'finishing', outageSince: w.at - 60000 });
  const monitor = { selfOnline: async () => true, probeServer: async () => ({ ok: false, ip: OLD_IP }) };
  await assert.rejects(w.createWorker({ monitor }).migrate({ automatic: true, planned: { stage: 'finish', at: w.at } }), /финальный бэкап/);
  assert.equal(w.log.freezes.length, 2);
  assert.match(w.log.freezes[1].proxy, /StrictHostKeyChecking=yes/);
  assert.doesNotMatch(w.log.freezes[1].proxy, /HostKeyAlias/);
  assert.ok(!w.log.root.some(c => c.script.includes('restore.sh --finish')));
  assert.equal(w.log.unfreezes.length, 1);
  assert.equal(w.log.orders.length, 1);
});

test('расписание: сбой финального архива приводит к разморозке, переключение не запускается', async () => {
  const w = await scheduled('scheduled-freeze-failure', { freeze: 'none' });
  await assert.rejects(w.finish(), /не замораживается/);
  assert.equal(w.log.freezes.length, 2);
  assert.equal(w.log.unfreezes.length, 1);
  assert.ok(!w.log.root.some(({ script }) => script.includes('restore.sh --finish')));
  assert.deepEqual(w.log.removed, ['7300001']);
  assert.equal(w.plannedState.get('job').phase, 'failed');
});

test('расписание: когда VPN-имя ещё на старом IP, оба VPS сохраняются', async () => {
  const w = await scheduled('scheduled-dns-failure', { vpnSynced: false });
  await assert.rejects(w.finish(), /портал и имя VPN не подтвердили переход/);
  assert.equal(w.plannedState.get('job').phase, 'needs-check');
  assert.equal(w.state.get('rotation'), null);
  assert.deepEqual(w.orders.list(), []);
  assert.deepEqual(w.log.removed, []);
  assert.equal(w.log.unfreezes.length, 0);
});

test('расписание: подтверждённый сбой до DNS откатывается, неопределённый сбой сохраняет оба VPS', async () => {
  const beforeDns = await scheduled('scheduled-finish6', { failAt: 'finish6' });
  await assert.rejects(beforeDns.finish(), /6\/7/);
  assert.equal(beforeDns.plannedState.get('job').phase, 'failed');
  assert.equal(beforeDns.log.unfreezes.length, 1);
  assert.deepEqual(beforeDns.log.removed, ['7300001']);

  const duringDns = await scheduled('scheduled-finish7', { failAt: 'finish7' });
  await assert.rejects(duringDns.finish(), /7\/7/);
  assert.equal(duringDns.plannedState.get('job').phase, 'needs-check');
  assert.deepEqual(duringDns.log.removed, []);
  assert.equal(duringDns.log.unfreezes.length, 0);
});

test('переезд: плановый — заказ, подготовка, заморозка, перенос, проверка, старый — на удаление', { skip: !HAS_TOOLS && 'нет age' }, async () => {
  const w = await world('planned');
  const r = await w.migration.migrate({ reason: 'по команде' });
  assert.equal(r.ok, true, w.log.out.join('\n'));
  assert.equal(r.reachable, true);

  // порядок на новом сервере
  const steps = w.log.root.map((c) => c.script.split('\n')[0].slice(0, 40));
  const at = (re) => w.log.root.findIndex((c) => re.test(c.script));
  assert.ok(at(/authorized_keys/) < at(/git clone/) && at(/git clone/) < at(/--prepare/) && at(/--prepare/) < at(/--finish/), steps.join('\n'));
  assert.match(w.log.root[at(/--finish/)].script, /--finish --key-file \/root\/family-vpn-migrate\/key --caddy \/root\/family-vpn-migrate\/caddy\.tar\.gz\.age \/root\/family-vpn-migrate\/backup\.tar\.gz\.age/);
  assert.match(w.log.root.at(-1).script, /sed -i '\/family-vpn-dispatcher-migration\/d' \/root\/\.ssh\/authorized_keys/, 'ключ диспетчера у root убран');
  assert.equal(w.log.freezes.length, 1, 'заморожен напрямую с первого раза');

  // пароль root — только через SSHPASS, не в аргументах
  for (const c of w.log.root) {
    assert.equal(c.password, 'RootPassw0rdFromOrder123');
    assert.ok(!c.args.join(' ').includes('RootPassw0rd'));
  }

  // на сервер — перешифрованный разовым ключом бэкап: открывается им, а ключ — не ключ диспетчера
  const up = uploads(w.log);
  assert.deepEqual(up.map(([n]) => n), ['backup.tar.gz.age', 'key', 'backup.tar.gz.age', 'caddy.tar.gz.age', 'key']);
  const dispatcherKey = readFileSync(w.keys.ageFile, 'utf8');
  const [, firstKey] = up[1];
  const [, finalKey] = up[4];
  assert.ok(!dispatcherKey.includes(firstKey.toString().trim()), 'закрытый ключ диспетчера на сервер не уходит');
  assert.notEqual(firstKey.toString(), finalKey.toString(), 'для каждого шага — свой разовый ключ');
  assert.deepEqual(open(firstKey.toString(), up[0][1]).stdout, w.plainLatest, '--prepare — с последним часовым бэкапом');
  assert.deepEqual(open(finalKey.toString(), up[2][1]).stdout, w.plainFinal, '--finish — с финальным бэкапом заморозки');
  assert.equal(open(finalKey.toString(), up[3][1]).stdout.toString(), 'CADDY-CERTS');

  // итог: рабочий сервер не в учёте брошенных, расписание отсчитывается от этого переезда
  assert.deepEqual(w.orders.list(), []);
  assert.equal(w.state.get('rotation').server.ip, NEW_IP);
  assert.equal(w.state.get('migration').phase, 'done');
  assert.equal(w.log.trusted, 1, 'старый ключ SSH забыт');
  assert.equal(existsSync(join(w.dataDir, 'migration.lock')), false);
  assert.match(readFileSync(join(w.dataDir, 'servers', 'family-vpn-20261114-0900.json'), 'utf8'), /RootPassw0rdFromOrder123/, 'пароль root нового сервера сохранён');
  // прежний сервер создан не диспетчером — не удаляется, только сообщение
  assert.deepEqual(w.log.removed, []);
  assert.match(w.log.notes.at(-1), /✅ Переезд по команде закончен[\s\S]*proxyizi\.duckdns\.org → 203\.0\.113\.9[\s\S]*vless-2 \(id 7269056\) создан не диспетчером — удалите его сами[\s\S]*remove 7269056 --yes --foreign/);
});

test('переезд: выбранный тариф распродан — сначала дешевле в том же дата-центре, затем дороже', async () => {
  let w = await world('tariff-ok', { soldout: [], fakeAge: true });
  await w.migration.migrate();
  assert.equal(w.log.orders[0].os, 'os-7864');

  w = await world('tariff-next', { soldout: [w.config.zomro.pricelist], fakeAge: true });
  const r = await w.migration.migrate();
  assert.equal(r.ok, true, w.log.out.join('\n'));
  assert.equal(w.log.orders[0].pricelist, '7920');
  assert.equal(w.log.orders[0].os, 'os-7920');
  assert.ok(w.log.out.some((l) => /Выбранный тариф у Zomro сейчас заказать нельзя \(T\d+ \(0\.36 EUR за день\) — распродан\) — заказываю T7920 \(0\.31 EUR за день\)/.test(l)), w.log.out.join('\n'));
  assert.ok(w.log.notes.some((n) => /ℹ️ Тариф у Zomro сейчас заказать нельзя[\s\S]*беру T7920, 0\.31 EUR за день/.test(n)));

  w = await world('tariff-up', { soldout: ['7864', '7920'], fakeAge: true });
  await w.migration.migrate();
  assert.equal(w.log.orders[0].pricelist, '8100');

  w = await world('tariff-none', { soldout: [w.config.zomro.pricelist, '8100', '7920'], fakeAge: true });
  await assert.rejects(w.migration.migrate(), /ни один хостер не дал сервер — Zomro: в дата-центре Netherlands-3 сейчас нельзя заказать ни один тариф/);
  assert.equal(w.log.orders.length, 0, 'ничего не заказано — деньги и 90 минут не потрачены');
});

// Настоящие выбор тарифа, заказ, опрос Zomro и очередь удаления. Часы и ответы API — тестовые.
const twenty = 20 * 60000;
const statsOf = w => createTariffStats(w.dataDir, w.now).snapshot(w.config.zomro);
async function delayedVps(name, { readyAfter = [Infinity, 0], aezaFirst = false, single = false, cancelRetry = false,
  offline = false, lostImage = false, observation = () => ({}) } = {}) {
  const w = await world(name, { fakeAge: true });
  const { config, now, wait, orders } = w;
  config.zomro.pricelist = '7920';
  config.aeza = { product: '41', buildTimeout: twenty, sshTimeout: twenty };
  config.providers = aezaFirst ? ['aeza', 'zomro'] : ['zomro', 'aeza'];
  const cancel = createCancel(w.dataDir, { now });
  const paid = [];
  const imageReads = [];
  const removed = [];
  const instances = [];
  const reads = [];
  const fetch = async (_, { body }) => {
    const reply = doc => Response.json({ doc });
    switch (body.get('func')) {
      case 'subaccount': return reply({ elem: { balance: '5 EUR' } });
      case 'instances':
        if (offline && instances.length && now() >= instances[0].at + twenty) {
          throw Object.assign(new Error('DNS'), { code: 'EAI_AGAIN' });
        }
        return reply({ elem: instances.map((v, i) => ({
          ...v, module_failed: 'off', processingmodule_failed: 'off',
          ...(now() - v.at >= readyAfter[i] ? { instance_status: 'active', ip: NEW_IP } : {}),
          ...observation(i, reads[i] = (reads[i] ?? 0) + 1, cancel)
        })) });
      case 'v2.instances.order.param': {
        const tariff = body.get('pricelist');
        imageReads.push(tariff);
        if (body.has('sok') || body.get('datacenter') !== '17' || body.get('order_period') !== '-50') throw Error('неверный запрос каталога');
        if (lostImage && instances.length) return reply({});
        return reply({ slist: { name: 'instances_os', val: { key: `os-${tariff}`, depend: 'pub', value: 'Ubuntu 24.04' } } });
      }
      case 'instances.order.param': {
        const tariff = body.get('pricelist');
        if (!body.has('sok')) {
          if (cancelRetry && instances.length) cancel.request('abort');
          return reply({ slist: [
            { name: 'addon_1', val: { key: '2', value: 'IPv4' } },
            { name: 'autoprolong', val: { key: '-50', value: '0.36 EUR за день' } }
          ] });
        }
        paid.push({ tariff, os: body.get('instances_os'), at: now(), queued: orders.queue().map(q => q.id) });
        instances.push({ id: String(8001 + instances.length), servername: body.get('servername'), instance_status: 'building',
          datacenter: body.get('datacenter'), pricelist_id: tariff, at: now() });
        return reply({ ok: 'ok' });
      }
      case 'instances.delete': removed.push(body.get('elid')); return reply({ ok: 'ok' });
      default: throw Error('неожиданный вызов API');
    }
  };
  const journal = createMigrationLog(config, now);
  const zomro = createCloud({ settings: config.zomro, now, wait, fetch, trace: journal.write });
  zomro.tariffs = async () => (single ? ['7920'] : ['7920', '7864', '8100']).map((pricelist, i) => ({
    pricelist, name: `T${pricelist}`, datacenter: '17', price: `${0.31 + i * 0.05} EUR за день`, perDay: 0.31 + i * 0.05, available: true
  }));
  const aeza = {
    servers: async () => [], balance: async () => ({ amount: 5, currency: 'EUR' }),
    order: async () => { paid.push({ tariff: 'aeza' }); throw Object.assign(Error('нет мест'), { status: 400 }); }
  };
  const worker = () => w.createWorker({ clouds: { zomro, aeza }, cancel, journal });
  return { ...w, worker, paid, instances, removed, zomro, imageReads };
}

test('переезд: через 20 минут первый VPS в очереди до второй оплаты, новый тариф и образ, настройки прежние', async () => {
  const w = await delayedVps('switch-build');
  const result = await w.worker().migrate();
  assert.equal(result.server.id, '8002');
  assert.deepEqual(w.paid.map(p => [p.tariff, p.os, p.queued]), [['7920', 'os-7920', []], ['7864', 'os-7864', ['8001']]]);
  assert.equal(w.paid[1].at - w.paid[0].at, twenty);
  assert.match(history(w), /VPS 8001 — instance_status=building, module_failed=off, processingmodule_failed=off/);
  assert.doesNotMatch(history(w), /перепроверяю ошибку/);
  assert.deepEqual(w.imageReads, ['7920', '7920', '7864', '7864']);
  assert.notEqual(w.instances[0].servername, w.instances[1].servername);
  assert.equal(w.config.zomro.pricelist, '7920');
  assert.equal(w.state.get('migration').orderNumber, 2);
  assert.deepEqual(w.orders.billing.events().map(e => e.id).sort(), ['8001', '8002']);
  assert.match(history(w), /в очереди на удаление[\s\S]*меняю тариф 7920 на 7864[\s\S]*Заказ 2\/2/);
  assert.ok(w.log.notes.some(line => line.includes('меняю тариф 7920 на 7864')));
  assert.deepEqual(w.removed, []);
  await w.orders.sweep({ cloud: w.zomro, notify: async () => {} });
  assert.deepEqual(w.removed, [], 'во время сборки Zomro не принимает удаление');
  w.instances[0].instance_status = 'active';
  await w.orders.sweep({ cloud: w.zomro, notify: async () => {} });
  assert.deepEqual(w.removed, ['8001']);
});

test('переезд: каждый флаг Zomro подтверждается сразу, старый VPS в очереди до смены тарифа в ту же минуту', async () => {
  for (const flag of ['module_failed', 'processingmodule_failed']) {
    const w = await delayedVps(`fast-${flag}`, {
      observation: (i, n) => !i && n >= 2 ? { [flag]: { $: 'on' } } : {}
    });
    const result = await w.worker().migrate();
    assert.equal(result.server.id, '8002');
    assert.deepEqual(w.paid.map(p => [p.tariff, p.queued]), [['7920', []], ['7864', ['8001']]]);
    assert.equal(w.paid[1].at - w.paid[0].at, 15000, 'повторное чтение без 15-секундной задержки');
    assert.notEqual(w.instances[0].servername, w.instances[1].servername);
    const log = history(w);
    assert.match(log, /module_failed=off, processingmodule_failed=off[\s\S]*перепроверяю ошибку[\s\S]*подтверждена ошибка сборки[\s\S]*в очереди на удаление[\s\S]*меняю тариф 7920 на 7864/);
    assert.ok(log.includes(`подтверждена ошибка сборки (${flag}=on)`));
    assert.ok(w.log.notes.some(line => line.includes(`${flag}=on`)));
    assert.deepEqual(w.removed, []);
    assert.equal(statsOf(w).blocked.get('7920'), w.paid[1].at + 24 * 3600000);
    assert.equal(statsOf(w).lastSuccess.pricelist, '7864');
  }
});

test('авария: две мгновенные ошибки сборки останавливают переезд без оплаты Aeza и без заморозки', async () => {
  const w = await delayedVps('fast-limit', {
    readyAfter: [Infinity, Infinity],
    observation: i => i === 0 ? { module_failed: 'on' } : { processingmodule_failed: 'on', instance_status: 'error' }
  });
  w.config.autoProviders = ['zomro', 'aeza'];
  const start = w.now();
  await assert.rejects(w.worker().migrate({ automatic: true }), /лимит заказов за переезд \(2\/2\)/);
  assert.equal(w.now(), start);
  assert.deepEqual(w.paid.map(p => p.tariff), ['7920', '7864']);
  assert.deepEqual(w.orders.queue().map(e => e.id), ['8001', '8002']);
  assert.equal(w.orders.billing.events().length, 2);
  assert.deepEqual(w.log.freezes, []);
  assert.deepEqual([...statsOf(w).blocked.keys()], ['7920', '7864']);
  assert.equal(statsOf(w).lastSuccess, null);
});

test('после снятия блокировки аварийный заказ возвращается к настройке, даже если прошлый переезд завершился на другом тарифе', async () => {
  const w = await delayedVps('remember-success', { readyAfter: [Infinity, 210000, 90000] });
  await w.worker().migrate();
  const stats = statsOf(w);
  assert.equal(stats.blocked.get('7920'), w.paid[0].at + twenty + 24 * 3600000);
  assert.equal(stats.lastSuccess.pricelist, '7864');
  assert.deepEqual(stats.rows.map(r => [r.pricelist, r.successes, r.failures, r.totalMs]), [
    ['7920', 0, 1, 0], ['7864', 1, 0, 210000]
  ]);
  await w.wait(4 * 24 * 3600000);
  assert.equal(statsOf(w).blocked.size, 0);
  await w.worker().migrate({ automatic: true });
  assert.deepEqual(w.paid.map(p => p.tariff), ['7920', '7864', '7920']);
  assert.equal(w.state.get('migration').orderNumber, 1);
  assert.equal(statsOf(w).rows.find(t => t.pricelist === '7920').totalMs, 90000);
  assert.equal(statsOf(w).lastSuccess.pricelist, '7920');
  assert.ok(w.log.notes.every(line => !line.includes('беру тариф последнего успешного переезда')));
  assert.equal(w.config.zomro.pricelist, '7920');
});

test('старая статистика с тарифом 7759 не меняет заказ 7864 при ручном, плановом и аварийном переезде', async () => {
  for (const mode of ['manual', 'planned', 'emergency']) {
    const w = await delayedVps('configured-' + mode, { readyAfter: [Infinity, 0] });
    w.config.zomro.pricelist = '7864';
    const prior = { datacenter: '17', pricelist: '7759' };
    writeFileSync(join(w.dataDir, 'zomro-tariffs.json'), JSON.stringify({
      preferred: { ...prior, configured: '7864' },
      rows: [{ ...prior, successes: 1, failures: 0, totalMs: 184000, blockedUntil: 0 }]
    }));
    w.zomro.tariffs = async () => [['7759', 0.72], ['7871', 0.62], ['7864', 0.36], ['7920', 0.31]]
      .map(([pricelist, perDay]) => ({ datacenter: '17', pricelist, name: `T${pricelist}`, price: `${perDay} EUR за день`, perDay, available: true }));
    const opts = { automatic: mode !== 'manual' };
    if (mode === 'planned') {
      const at = w.now() + 3600000;
      w.state.set('startedAt', w.now());
      w.plannedState.set('job', { at, key: rotationKey(w.config, w.state), phase: 'preparing' });
      opts.planned = { stage: 'prepare', at };
    }
    await w.worker().migrate(opts);
    assert.deepEqual(w.paid.map(p => p.tariff), ['7864', '7920'], mode);
    assert.deepEqual(w.imageReads, ['7864', '7864', '7920', '7920']);
    assert.equal(w.config.zomro.pricelist, '7864');
    assert.deepEqual([...statsOf(w).blocked.keys()], ['7864']);
    assert.doesNotMatch(history(w), /запомнил тариф|беру тариф последнего/);
  }
});

test('заблокированный 7864 пропускаем, первый заказ дешевле, после его сбоя видна причина подорожания', async () => {
  const w = await delayedVps('configured-blocked', { readyAfter: [Infinity, 0] });
  w.config.zomro.pricelist = '7864';
  const stats = createTariffStats(w.dataDir, w.now);
  const previous = { datacenter: '17', pricelist: '8100' };
  stats.built(previous, 180000);
  stats.markSuccessful(previous);
  stats.failed(w.config.zomro);
  await w.worker().migrate({ providers: ['zomro'] });
  assert.deepEqual(w.paid.map(p => p.tariff), ['7920', '8100']);
  assert.match(history(w), /пропущены тарифы: 7864 исключён до [^\n]+[\s\S]*меняю тариф 7920 на 8100/);
  assert.equal(w.config.zomro.pricelist, '7864');
});

test('блокировка не тратит попытку, новый переезд после двух ошибок не платит за них повторно', async () => {
  const w = await delayedVps('skip-blocked', { readyAfter: [Infinity, Infinity, Infinity, 0] });
  await assert.rejects(w.worker().migrate(), /лимит заказов/);
  await assert.rejects(w.worker().migrate(), /лимит заказов/);
  assert.deepEqual(w.paid.map(p => p.tariff), ['7920', '7864', '8100', 'aeza']);
  assert.equal(statsOf(w).blocked.size, 3);
  assert.deepEqual(w.orders.queue().map(e => e.id), ['8001', '8002', '8003']);
  await w.wait(w.paid[1].at + 24 * 3600000 - w.now());
  assert.deepEqual([...statsOf(w).blocked.keys()], ['7864', '8100']);
  await w.worker().migrate();
  assert.equal(w.paid.at(-1).tariff, '7920');
  assert.equal(statsOf(w).lastSuccess.pricelist, '7920');
});

test('сборка успешна, но перенос сорвался — тариф не блокируется и не отмечается успешным переездом', async () => {
  const w = await world('no-preference', { soldout: ['7864'], fakeAge: true, failAt: 'finish6' });
  await assert.rejects(w.migration.migrate(), /restore/);
  const stats = statsOf(w);
  assert.equal(stats.lastSuccess, null);
  assert.equal(stats.blocked.size, 0);
  assert.deepEqual(stats.rows.map(t => [t.pricelist, t.successes, t.failures]), [['7920', 1, 0]]);
});

test('ошибка статистики до заказа защищает от оплаты, после заказа сохраняет готовый VPS', async () => {
  const before = await delayedVps('stats-broken');
  writeFileSync(join(before.dataDir, 'zomro-tariffs.json'), '{');
  await assert.rejects(before.worker().migrate({ providers: ['zomro'] }), /zomro-tariffs.json/);
  assert.deepEqual(before.paid, []);

  const after = await delayedVps('stats-read-only', { readyAfter: [0] });
  mkdirSync(join(after.dataDir, `zomro-tariffs.json.${process.pid}.tmp`));
  assert.equal((await after.worker().migrate()).server.id, '8001');
  assert.equal(after.paid.length, 1);
  assert.deepEqual(after.removed, []);
  assert.match(history(after), /Не удалось сохранить статистику тарифов Zomro/);
});

test('переезд: разовые и разные флаги, неизвестные значения и флаги активного VPS не вызывают второй заказ', async () => {
  const w = await delayedVps('fast-transient', {
    readyAfter: [45000],
    observation: (_, n) => [
      { module_failed: 'on' }, { processingmodule_failed: 'on' },
      { module_failed: 'off', processingmodule_failed: 'off' },
      { module_failed: 'unknown-secret', processingmodule_failed: { value: 'on' } },
      { module_failed: 'on', processingmodule_failed: 'on' }
    ][n - 1]
  });
  assert.equal((await w.worker().migrate()).server.id, '8001');
  assert.equal(w.paid.length, 1);
  assert.deepEqual(w.orders.queue(), []);
  assert.match(history(w), /module_failed=\?, processingmodule_failed=\?[\s\S]*instance_status=active, module_failed=on/);
  assert.doesNotMatch(history(w), /unknown-secret|подтверждена ошибка сборки/);
});

test('переезд: потеря связи при перепроверке сбрасывает признак ошибки, готовый VPS сохраняется', async () => {
  const w = await delayedVps('fast-offline', {
    observation: (_, n) => {
      if (n >= 2 && n <= 4) throw Object.assign(new Error('DNS'), { code: 'EAI_AGAIN' });
      return n === 6 ? { instance_status: 'active', ip: NEW_IP } : { module_failed: 'on' };
    }
  });
  assert.equal((await w.worker().migrate()).server.id, '8001');
  assert.equal(w.paid.length, 1);
  assert.deepEqual(w.orders.queue(), []);
  assert.equal(history(w).match(/перепроверяю ошибку/g)?.length, 2);
  assert.match(history(w), /EAI_AGAIN/);
});

test('переезд: смена ID или отмена при перепроверке ошибки не приводит ко второй покупке', async () => {
  const changed = await delayedVps('fast-changed', {
    observation: (_, n) => ({ module_failed: 'on', id: n === 1 ? '8001' : '8002' })
  });
  await assert.rejects(changed.worker().migrate(), /итог заказа.*неизвестен/);
  assert.equal(changed.paid.length, 1);
  assert.deepEqual(changed.orders.queue(), []);
  const cancelled = await delayedVps('fast-cancelled', {
    observation: (_, n, cancel) => {
      if (n === 2) cancel.request('abort');
      return { processingmodule_failed: 'on' };
    }
  });
  await assert.rejects(cancelled.worker().migrate(), /переезд отменён/);
  assert.equal(cancelled.paid.length, 1);
  assert.deepEqual(cancelled.orders.queue().map(e => e.id), ['8001']);
  assert.deepEqual(statsOf(changed).rows, []);
  assert.deepEqual(statsOf(cancelled).rows, []);
});

test('переезд: при смене тарифа каталог перестал отдавать образ — второй оплаты у Zomro нет', async () => {
  const w = await delayedVps('switch-no-ubuntu', { lostImage: true });
  w.config.providers = ['zomro'];
  await assert.rejects(w.worker().migrate(), /нет подтверждённого образа/);
  assert.deepEqual(w.paid.map(p => p.tariff), ['7920']);
  assert.deepEqual(w.orders.queue().map(q => q.id), ['8001']);
  assert.deepEqual(w.log.freezes, []);
});

test('авария: две зависшие сборки — обе в очереди через 40 минут, третий заказ и заморозка исключены', async () => {
  const w = await delayedVps('switch-limit', { readyAfter: [Infinity, Infinity] });
  w.config.autoProviders = ['zomro', 'aeza'];
  const start = w.now();
  await assert.rejects(w.worker().migrate({ automatic: true }), /лимит заказов за переезд \(2\/2\)/);
  assert.equal(w.now() - start, 2 * twenty);
  assert.deepEqual(w.paid.map(p => p.tariff), ['7920', '7864']);
  assert.deepEqual(w.orders.queue().map(e => e.id), ['8001', '8002']);
  assert.deepEqual(w.log.freezes, []);
  assert.equal(w.log.notes.some(s => s.includes('следующего хостера: Aeza')), false);
});

test('переезд: лимит общий с Aeza, при отсутствии замены исходный тариф не повторяется', async () => {
  const first = await delayedVps('aeza-first', { aezaFirst: true });
  await assert.rejects(first.worker().migrate(), /лимит заказов/);
  assert.deepEqual(first.paid.map(p => p.tariff), ['aeza', '7920']);
  const last = await delayedVps('aeza-last', { single: true });
  await assert.rejects(last.worker().migrate(), /лимит заказов/);
  assert.deepEqual(last.paid.map(p => p.tariff), ['7920', 'aeza']);
});

test('переезд: готовность на границе 20 минут, потеря сети и отмена при подборе тарифа не вызывают второй покупки', async () => {
  const ready = await delayedVps('just-ready', { readyAfter: [twenty] });
  ready.config.zomro.buildTimeout = 10 * 60000; // даже с коротким лимитом теста не платим повторно раньше срока
  assert.equal((await ready.worker().migrate()).server.id, '8001');
  assert.equal(ready.paid.length, 1);
  assert.deepEqual(ready.orders.queue(), []);
  const offline = await delayedVps('switch-offline', { offline: true });
  offline.config.zomro.buildTimeout = twenty + 60000;
  await assert.rejects(offline.worker().migrate(), /итог заказа.*неизвестен/);
  assert.equal(offline.paid.length, 1);
  assert.deepEqual(offline.orders.queue(), []);
  assert.deepEqual(statsOf(offline).rows, []);
  const cancel = await delayedVps('switch-cancel', { cancelRetry: true });
  await assert.rejects(cancel.worker().migrate(), /переезд отменён/);
  assert.equal(cancel.paid.length, 1);
  assert.deepEqual(cancel.orders.queue().map(e => e.id), ['8001']);
});

test('расписание 20h: после смены тарифа переключение использует подготовленный второй VPS без нового заказа', async () => {
  const w = await delayedVps('switch-planned');
  w.config.rotation.intervalHours = 20;
  w.config.rotation.overlapHours = 1;
  const at = w.now() + 3600000;
  w.state.set('startedAt', w.now());
  w.plannedState.set('job', { at, key: rotationKey(w.config, w.state), phase: 'preparing' });
  const stage = stage => w.worker().migrate({ automatic: true, planned: { stage, at } });
  await stage('prepare');
  const job = w.plannedState.get('job');
  assert.equal(job.server.id, '8002');
  assert.equal(statsOf(w).lastSuccess, null);
  assert.equal(statsOf(w).rows.length, 2);
  await w.wait(at - w.now());
  w.plannedState.set('job', { ...job, phase: 'finishing' });
  assert.equal((await stage('finish')).ok, true);
  assert.equal(w.paid.length, 2);
  assert.equal(w.orders.billing.events().length, 2, 'переключение не дублирует расходы');
  assert.equal(w.state.get('rotation').server.orderedAt, w.paid[1].at);
  assert.equal(statsOf(w).lastSuccess.pricelist, '7864');
  assert.deepEqual(statsOf(w).rows.map(t => [t.successes, t.failures]), [[0, 1], [1, 0]]);
});

test('20h: после подтверждения переезда сокращаем ожидание старого VPS до часа перед продлением', async () => {
  const w = await world('paid-end', { oldOurs: true, fakeAge: true });
  w.config.rotation.intervalHours = 20;
  const paidUntil = w.now() + 90 * 60000;
  w.state.set('rotation', { lastAt: w.now() - 20 * 3600000, server: { provider: 'zomro', id: '7269056', ip: OLD_IP, paidUntil } });
  await w.migration.migrate();
  const [e] = w.orders.list();
  assert.equal(e.purpose, 'old');
  assert.equal(e.until, paidUntil - 3600000);
  assert.equal(e.replacement.ip, NEW_IP);
  assert.equal(e.replacement.vpnHost, 'vpn-fixture.duckdns.org');
});

test('вручную и при аварии: нельзя удалить старый VPS, если имя VPN не перешло или нет нового бэкапа', async () => {
  for (const dns of [false, true]) {
    const w = await world(`protect-${dns}`, { oldOurs: true, fakeAge: true, vpnSynced: dns });
    const overrides = dns ? { backups: {
      latest: () => ({ file: join(w.dataDir, 'latest.age') }),
      freeze: async () => ({ backup: join(w.dataDir, 'final.age'), caddy: join(w.dataDir, 'caddy.age') }),
      trustHost: async () => {}, pull: async () => ({ ok: false, error: 'нет ответа' })
    } } : {};
    await assert.rejects(w.createWorker(overrides).migrate({ automatic: dns }), dns ? /не получен бэкап/ : /имя VPN/);
    assert.equal(w.state.get('migration').needsCheck, true);
    assert.equal(w.state.get('rotation'), null);
    assert.deepEqual(w.orders.list(), []);
    assert.deepEqual(w.log.removed, []);
  }
});

test('переезд: старый сервер свой — удаляется через MIGRATE_KEEP_OLD_H часов', { skip: !HAS_TOOLS && 'нет age' }, async () => {
  const w = await world('old-ours', { oldOurs: true });
  await w.migration.migrate();
  const [entry] = w.orders.list();
  assert.equal(entry.name, 'family-vpn-20261111-0100');
  assert.equal(entry.until - entry.orderedAt, 2 * 3600000);
  assert.match(w.log.notes.at(-1), /Старый сервер family-vpn-20261111-0100 удалю через 2 ч/);
});

test('переезд: из РФ старый сервер закрыт — заморозка через новый сервер', { skip: !HAS_TOOLS && 'нет age' }, async () => {
  const w = await world('blocked', { probe: 'down', freeze: 'proxy' });
  await w.migration.migrate({ reason: 'аварийно' });
  assert.equal(w.log.freezes.length, 2);
  assert.match(w.log.freezes[1].proxy, /^ssh .* -W %h:%p root@203\.0\.113\.9$/);
  assert.match(w.log.freezes[1].proxy, /-i \S+[\\/]ssh[\\/]id_ed25519/, 'ключом диспетчера');
  const log = history(w);
  assert.match(log, /заморозить старый сервер — напрямую[\s\S]*заморозить старый сервер — через новый сервер/);
  assert.doesNotMatch(log, /id_ed25519|known_hosts_root|RootPassw0rdFromOrder123/);
  assert.ok(uploads(w.log).some(([n]) => n === 'caddy.tar.gz.age'), 'сертификаты со старого — через новый сервер');
});

test('переезд: старый сервер мёртв совсем — с последнего бэкапа, без сертификатов', { skip: !HAS_TOOLS && 'нет age' }, async () => {
  const w = await world('dead', { probe: 'down', freeze: 'none' });
  const r = await w.migration.migrate({ reason: 'аварийно' });
  assert.equal(r.ok, true);
  const finish = w.log.root.find((c) => /--finish/.test(c.script)).script;
  assert.ok(!finish.includes('--caddy'));
  const up = uploads(w.log);
  assert.deepEqual(up.map(([n]) => n), ['backup.tar.gz.age', 'key', 'backup.tar.gz.age', 'key']);
  assert.deepEqual(open(up[3][1].toString(), up[2][1]).stdout, w.plainLatest);
  assert.ok(w.log.notes.some((t) => /Старый сервер не отвечает ни из РФ, ни из-за рубежа — переезжаю с последнего бэкапа/.test(t)));
});

test('переезд: старый доступен из РФ, но не замораживается — стоп, чтобы не было двух ботов', { skip: !HAS_TOOLS && 'нет age' }, async () => {
  const w = await world('no-freeze', { freeze: 'none' });
  await assert.rejects(w.migration.migrate(), /не замораживается — переезд остановлен/);
  assert.ok(!w.log.root.some((c) => /--finish/.test(c.script)));
  assert.deepEqual(w.log.removed, ['7300001'], 'новый сервер удалён');
  assert.deepEqual(w.log.unfreezes, []);
});

test('переезд: попытки DuckDNS остаются в журнале после успеха и после ошибки на шаге 7', async () => {
  const first = '⚠ DuckDNS не подтвердил обновление — попытка 1/3, HTTP 502, ответ «Bad Gateway». Повтор через 5 с';
  const success = '✓ DuckDNS — попытка 2/3, HTTP 200, ответ «OK»';
  const refusal = 'DuckDNS не подтвердил обновление — попытка 2/3, HTTP 403, ответ «Forbidden»';
  const noise = '✓ сообщение Docker\n'.repeat(14);
  for (const ok of [true, false]) {
    const result = {
      code: ok ? 0 : 1,
      stdout: Buffer.from(`▶ 7/7 Имена DuckDNS и HTTPS\nDNS_NAMES proxyizi.duckdns.org vpn-fixture.duckdns.org\n${first}\n` +
        (ok ? `${success}\nDNS_PHASE accepted\n${noise}` : 'DNS_PHASE requested\n')),
      stderr: ok ? '' : `${noise}${refusal}\n✗ Остановка на шаге «7/7 Имена DuckDNS и HTTPS»`
    };
    const w = await world(`duckdns-retry-${ok}`, {
      fakeAge: true, ssh: (script) => /restore\.sh --finish/.test(script) ? result : undefined
    });
    if (ok) {
      assert.equal((await w.migration.migrate()).ok, true);
    } else {
      await assert.rejects(w.migration.migrate(), /HTTP 403/);
      const saved = readFileSync(join(w.dataDir, 'migration', 'last-failure.log'), 'utf8');
      assert.ok(saved.includes(first) && saved.includes(refusal));
      assert.deepEqual(w.log.removed, []);
      assert.deepEqual(w.log.unfreezes, []);
    }
    const output = w.log.out.join('\n');
    assert.ok(output.includes(first) && output.includes(ok ? success : refusal));
    assert.equal(w.log.root.filter(({ script }) => /restore\.sh --finish/.test(script)).length, 1);
    assert.equal(w.log.orders.length, 1);
  }
});

test('переезд: сбой подготовки — старый не тронут, новый удалён', { skip: !HAS_TOOLS && 'нет age' }, async () => {
  const w = await world('fail-prepare', { failAt: 'prepare' });
  await assert.rejects(w.migration.migrate(), /restore\.sh --prepare: код 1[\s\S]*4\/7 AmneziaWG/);
  assert.deepEqual(w.log.freezes, []);
  assert.deepEqual(w.log.removed, ['7300001']);
  assert.deepEqual(w.orders.list(), [], 'удалённый новый сервер вычеркнут из учёта');
  assert.match(w.log.notes.at(-1), /⚠️ Переезд по команде не удался[\s\S]*Старый сервер не трогали/);
  assert.equal(w.state.get('migration').phase, 'failed');
  assert.equal(existsSync(join(w.dataDir, 'migration.lock')), false);
});

// ssh не дошёл до сервера: команда не выполнялась
const REFUSED = { code: 255, stdout: Buffer.alloc(0), stderr: 'ssh: connect to host 203.0.113.9 port 22: Connection refused\r\n' };

test('переезд: сразу после сборки сервер перезагрузился — SSH ждём, prepare повторяем, сервер не удаляем', { skip: !HAS_TOOLS && 'нет age' }, async () => {
  // 22.11.2026: «Сервер готов» через минуту, загрузки прошли, а restore.sh --prepare — Connection refused
  let settleFails = 2;
  let prepareFails = 3;
  const w = await world('reboot-after-build', {
    ssh: (script) => {
      if (/cloud-init/.test(script) && settleFails > 0) {
        settleFails -= 1;
        return settleFails ? REFUSED : { code: 5, stdout: Buffer.alloc(0), stderr: '' };
      }
      if (/restore\.sh --prepare/.test(script) && prepareFails > 0) {
        prepareFails -= 1;
        return REFUSED;
      }
      return undefined;
    }
  });
  const r = await w.migration.migrate();
  assert.equal(r.ok, true, w.log.out.join('\n'));
  assert.deepEqual(w.log.removed, [], 'новый сервер не удалён');
  const settle = w.log.root.findIndex((c) => /cloud-init status --wait/.test(c.script));
  assert.ok(settle >= 0 && settle < w.log.root.findIndex((c) => /authorized_keys/.test(c.script)), 'готовность SSH — до первых команд');
  assert.equal(w.log.root.filter((c) => /cloud-init status --wait/.test(c.script)).length, 3);
  assert.equal(w.log.root.filter((c) => /restore\.sh --prepare/.test(c.script)).length, 4, 'prepare повторён после отказа в соединении');
  assert.ok(w.log.out.some((l) => /SSH 203\.0\.113\.9 не принял соединение \(ssh: connect to host 203\.0\.113\.9 port 22: Connection refused\)/.test(l)));
});

test('переезд: SSH нового сервера так и не вернулся — по истечении ZOMRO_SSH_MIN откат, новый удалён', { skip: !HAS_TOOLS && 'нет age' }, async () => {
  const w = await world('ssh-gone', { ssh: (script) => (/restore\.sh --prepare/.test(script) ? REFUSED : undefined) });
  const t0 = w.now();
  await assert.rejects(w.migration.migrate(), /restore\.sh --prepare: код 255[\s\S]*Connection refused/);
  assert.ok(w.now() - t0 >= w.config.zomro.sshTimeout, 'сдались не раньше ZOMRO_SSH_MIN');
  assert.deepEqual(w.log.removed, ['7300001']);
  assert.match(w.log.notes.at(-1), /Старый сервер не трогали/);
});

test('переезд: сбой самой команды на сервере не повторяется', { skip: !HAS_TOOLS && 'нет age' }, async () => {
  const w = await world('no-retry', { failAt: 'prepare' });
  await assert.rejects(w.migration.migrate(), /код 1/);
  assert.equal(w.log.root.filter((c) => /restore\.sh --prepare/.test(c.script)).length, 1);
});

test('переезд: сбой до переноса имён — старый разморожен, новый удалён', { skip: !HAS_TOOLS && 'нет age' }, async () => {
  const w = await world('fail-finish6', { failAt: 'finish6' });
  await assert.rejects(w.migration.migrate(), /6\/7/);
  assert.deepEqual(w.log.unfreezes, [{}], 'разморожен тем же путём, что заморожен');
  assert.deepEqual(w.log.removed, ['7300001']);
  assert.match(w.log.notes.at(-1), /Старый сервер снова работает/);
});

test('переезд: контейнеры на новом не запустились — ошибка docker в сообщении, весь вывод — в файле на диспетчере', { skip: !HAS_TOOLS && 'нет age' }, async () => {
  const w = await world('fail-finish5', { failAt: 'finish5' });
  const err = await w.migration.migrate().then(() => null, (e) => e);
  assert.ok(err);
  assert.match(err.message, /restore\.sh --finish: код 1\n▶ 5\/7 Портал с прежними настройками и базой\nError response from daemon: failed to set up container networking: network family-vpn_default not found\n✗ Остановка на шаге «5\/7/, 'ошибка docker не вытеснена журналами');
  assert.doesNotMatch(err.message, /строка журнала/);
  const file = join(w.dataDir, 'migration', 'last-failure.log');
  assert.match(err.message, new RegExp(`журналы — в ${file.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')} на диспетчере`));
  const saved = readFileSync(file, 'utf8');
  assert.match(saved, /restore\.sh --finish на 203\.0\.113\.9: код 1/);
  assert.match(saved, /строка журнала 15/);
  assert.deepEqual(w.log.removed, ['7300001'], 'откат как раньше');
});

test('переезд: сбой на шаге с именами — не откатывать (иначе два бота), громкое сообщение', { skip: !HAS_TOOLS && 'нет age' }, async () => {
  const w = await world('fail-finish7', { failAt: 'finish7' });
  await assert.rejects(w.migration.migrate(), /7\/7/);
  assert.deepEqual(w.log.unfreezes, []);
  assert.deepEqual(w.log.removed, []);
  assert.deepEqual(w.orders.list(), [], 'новый сервер — рабочий: уборка его не тронет');
  assert.match(w.log.notes.at(-1), /имена уже на новом сервере 203\.0\.113\.9[\s\S]*Откатывать нечего/);
});

test('переезд: сервер не собрался — ничего не заморожено; два переезда сразу нельзя', { skip: !HAS_TOOLS && 'нет age' }, async () => {
  const w = await world('fail-build', { failAt: 'build' });
  await assert.rejects(w.migration.migrate(), /не стал активным/);
  assert.deepEqual(w.log.freezes, []);
  assert.deepEqual(w.log.removed, ['7300001'], 'заказанный сервер найден по имени и удалён');

  const busy = await world('busy');
  writeFileSync(join(busy.dataDir, 'migration.lock'), '{}');
  await assert.rejects(busy.migration.migrate(), /Переезд уже идёт/);
  assert.equal(existsSync(join(busy.dataDir, 'migration.lock')), true, 'чужой замок не снят');
});

test('монитор: пока идёт переезд, недоступность старого портала — не тревога', async () => {
  const { createMonitor } = await import('../src/monitor.js');
  const dataDir = join(dir, 'monitor-migrating');
  const config = loadConfig({ PORTAL_HOST: 'proxyizi.duckdns.org', DATA_DIR: dataDir, ALERT_AFTER_MIN: '1' });
  const { mkdirSync } = await import('node:fs');
  mkdirSync(dataDir, { recursive: true });
  const state = createState(dataDir);
  let clock = Date.UTC(2026, 10, 14, 9, 0);
  const notes = [];
  const fetch = async (url) => {
    if (/ya\.ru|vk\.com/.test(url)) return new Response('', { status: 200 });
    throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
  };
  const monitor = createMonitor({ config, state, notify: async (t) => notes.push(t), fetch, lookup: async () => ({ address: OLD_IP }), now: () => clock, log: { log() {}, error() {} } });
  state.set('monitor', { status: 'up', since: clock, ip: OLD_IP });
  state.set('migration', { phase: 'finish', updatedAt: clock });
  for (let i = 0; i < 5; i++) {
    clock += 60000;
    assert.equal((await monitor.tick()).status, 'migrating');
  }
  assert.deepEqual(notes, []);
  assert.equal(monitor.isUp(), true);
  // переезд упал и замер — через 2 часа после последнего шага тревога снова работает
  clock += 3 * 3600000;
  await monitor.tick();
  clock += 2 * 60000;
  await monitor.tick();
  assert.match(notes.at(-1), /🔴 Из РФ сервер недоступен/);
});
