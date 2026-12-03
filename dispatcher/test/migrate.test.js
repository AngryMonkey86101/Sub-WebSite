import { test, before, after } from 'node:test';
import { generateKeyPairSync } from 'node:crypto';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { createState } from '../src/state.js';
import { ensureKeys } from '../src/keys.js';
import { createOrders } from '../src/orders.js';
import { createMigration } from '../src/migrate.js';
import { createPlannedRotation, rotationKey } from '../src/plannedRotation.js';
import { ZomroError } from '../src/zomro.js';
import { createHostTrust } from '../src/hostTrust.js';
import { run as realRun } from '../src/run.js';
import { createTar } from '../../server/src/tar.js';

// Переезд (migrate.js): настоящие ключи age и перешифровка; Zomro, серверы и ssh — поддельные.

const HAS_TOOLS = ['age', 'age-keygen', 'ssh-keygen'].every((t) => spawnSync(t, ['--version']).error?.code !== 'ENOENT');
const OLD_IP = '45.91.201.169';
const NEW_IP = '203.0.113.9';
const signer = generateKeyPairSync('ed25519');
const trustEnv = {
  BACKUP_SIGNING_PUBLIC_KEY: signer.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  BACKUP_SIGNING_KEY: signer.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')
};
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
async function world(name, { oldOurs = false, probe = 'up', freeze = 'direct', failAt = null, ssh = null, soldout = null, fakeAge = false, vpnSynced = true, backupAge = 0, requireApproval = false } = {}) {
  const dataDir = join(dir, name);
  const config = loadConfig({ PORTAL_HOST: 'proxyizi.duckdns.org', DATA_DIR: dataDir, ZOMRO_USER: 'u@example.com', ZOMRO_PASSWORD: 'p', ...trustEnv });
  mkdirSync(dataDir);
  const keys = fakeAge ? { ageFile: 'fixture', sshFile: 'fixture', sshPublic: 'ssh-ed25519 fixture' } : await ensureKeys(dataDir);
  const state = createState(dataDir);
  const plannedState = createState(dataDir, 'planned-rotation.json');
  const handover = createState(dataDir, 'handover.json');
  let clock = Date.UTC(2026, 10, 14, 9, 0);
  const backupCreatedAt = backupAge === null ? null : clock - backupAge;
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

  const log = { orders: [], notes: [], root: [], removed: [], freezes: [], unfreezes: [], pulledFrom: [], trusted: 0, out: [] };
  let namesMoved = false;
  const oldServer = { id: '7269056', name: oldOurs ? 'family-vpn-20261111-0100' : 'vless-2', ip: OLD_IP, status: 'active', ours: oldOurs };
  let ordered = null;
  const cloud = {
    servers: async () => [oldServer, ...(ordered ? [{ id: '7300001', name: ordered.name, ip: NEW_IP, status: 'active', ours: true }] : [])],
    balance: async () => ({ amount: 3.2, currency: 'EUR' }),
    order: async (options = {}) => {
      log.orders.push(options);
      ordered = { name: 'family-vpn-20261114-0900', password: 'RootPassw0rdFromOrder123' };
      if (failAt === 'order') throw new Error('ответ хостера потерян');
      return ordered;
    },
    waitFor: async (n) => {
      if (failAt === 'build') throw new Error(`Сервер ${n} не стал активным за 90 мин`);
      return { id: '7300001', name: n, ip: NEW_IP, status: 'active', ours: true };
    },
    remove: async (id) => { log.removed.push(id); return true; },
    removeWhenReady: async (id) => { log.removed.push(id); return true; }
  };
  if (soldout) {
    const T = (pricelist, perDay) => ({ provider: 'zomro', datacenter: config.zomro.datacenter, datacenterName: 'Netherlands-3', pricelist, name: `T${pricelist}`, price: `${perDay} EUR за день`, perDay });
    cloud.tariffs = async () => [T(config.zomro.pricelist, 0.36), T('8100', 0.4), T('7920', 0.31)];
    cloud.check = async ({ list }) => list.map((t) => (soldout.includes(t.pricelist) ? { ...t, can: false, reason: 'распродан' } : { ...t, can: true, os: { id: `os-${t.pricelist}` } }));
  }
  const backups = {
    latest: () => ({ file: latestFile, size: 1, createdAt: backupCreatedAt }),
    verify: async () => ({ createdAt: backupCreatedAt }),
    freeze: async (options) => {
      log.freezes.push(options);
      const via = options.proxy ? 'proxy' : 'direct';
      if (freeze === 'broken-archive') throw new Error('не читается финальный бэкап');
      if (freeze === 'none' || (freeze === 'proxy' && via === 'direct')) {
        const err = new Error('нет связи с сервером по SSH');
        err.beforeCommand = true;
        throw err;
      }
      return { backup: join(dataDir, 'final.age'), caddy: join(dataDir, 'caddy.age') };
    },
    unfreeze: async (options) => { log.unfreezes.push(options); return true; },
    trustHost: async () => { log.trusted += 1; return true; },
    pull: async ({ targetIp }) => { log.pulledFrom.push(targetIp); return { ok: true }; }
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
      const dns = 'DNS_NAMES proxyizi.duckdns.org vpn-fixture.duckdns.org\nDNS_PHASE accepted\n';
      if (failAt === 'finish7') return { code: 1, stdout: Buffer.from(dns), stderr: '✗ Остановка на шаге «7/7 Имена DuckDNS и HTTPS»: Bind for 0.0.0.0:443 failed' };
      return { code: 0, stdout: Buffer.from(`▶ 7/7 Имена DuckDNS и HTTPS\n${dns}  ✓ Имена ведут сюда\n`), stderr: '' };
    }
    return { code: 0, stdout: Buffer.from(/git -C/.test(script) ? 'abc1234 последний коммит\n' : ''), stderr: '' };
  };
  const lookup = async (host) => ({ address: namesMoved && (host === config.portalHost || vpnSynced) ? NEW_IP : OLD_IP });
  const makeTrust = () => requireApproval ? createHostTrust(dataDir, { now }) : { verified: () => ({ file: 'verified-host', publicKey: 'fixture' }) };
  const createWorker = () => createMigration({ config, keys, state, plannedState, clouds: { zomro: cloud }, backups, monitor, orders, notify: async (t) => log.notes.push(t), run, lookup, now, wait, tcp: async () => true, out: (l) => log.out.push(l), hostTrust: makeTrust() });
  return { config, keys, state, plannedState, handover, orders, log, cloud, backups, monitor, migration: createWorker(), createWorker, makeTrust, dataDir, plainLatest, plainFinal, now, wait };
}

// загрузки на новый сервер по порядку: имя файла → содержимое
const uploads = (log) => log.root.filter((c) => /cat > \/root\/family-vpn-migrate\//.test(c.script)).map((c) => [c.script.match(/family-vpn-migrate\/([\w.]+) && chmod/)[1], c.input]);

async function scheduled(name, options = {}) {
  const w = await world(name, { ...options, fakeAge: true, oldOurs: true });
  const at = w.now() + 20 * 3600000;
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
  assert.equal(w.plannedState.get('job').phase, 'awaiting-vpn');
  assert.deepEqual(w.orders.list(), []);
  await w.createWorker().confirm({ ip: NEW_IP });
  assert.deepEqual(w.log.pulledFrom, [NEW_IP, NEW_IP]);
  assert.equal(w.plannedState.get('job').phase, 'done');
  assert.equal(w.state.get('rotation').server.id, '7300001');
  assert.deepEqual(w.orders.list().map(({ id, purpose }) => [id, purpose]), [['7269056', 'old']]);
});

test('проверка SSH: переезд ждёт открытый ключ, после перезапуска продолжает существующий заказ', async () => {
  const w = await world('ssh-approval', { fakeAge: true, requireApproval: true });
  const result = await w.migration.migrate();
  assert.equal(result.awaitingSsh, true);
  const waiting = w.handover.get('ssh');
  assert.equal(waiting.server.id, '7300001');
  assert.equal(w.state.get('migration').phase, 'awaiting-ssh');
  assert.equal(existsSync(join(w.dataDir, 'migration.lock')), false);
  assert.deepEqual(w.log.root, []);
  assert.deepEqual(w.log.freezes, []);
  await assert.rejects(w.createWorker().migrate(), /ожидающий проверки SSH/);
  await assert.rejects(w.createWorker().migrate({ resumeSsh: waiting.operationId }), /актуальный VPS/);

  const data = Buffer.concat([Buffer.from('0000000b7373682d6564323535313900000020', 'hex'), Buffer.alloc(32, 7)]);
  const hostKey = `ssh-ed25519 ${data.toString('base64')}`;
  w.makeTrust().approve('zomro', '7300001', hostKey);
  const restarted = createPlannedRotation({
    config: w.config, state: w.state, storage: w.plannedState, orders: w.orders, now: w.now,
    start: async ({ operationId }) => w.createWorker().migrate({ resumeSsh: operationId })
  });
  await restarted.tick({ status: 'up' });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(w.log.orders.length, 1);
  assert.equal(w.handover.get('ssh'), null);
  assert.equal(w.state.get('migration').phase, 'awaiting-vpn');
  assert.match(readFileSync(join(w.dataDir, 'host-keys', 'zomro-7300001'), 'utf8'), /^203\.0\.113\.9 ssh-ed25519 /);
  assert.ok(w.log.root.every(({ args }) => args.includes('StrictHostKeyChecking=yes') && args.includes('HostKeyAlgorithms=ssh-ed25519')));
});

test('проверка SSH: плановая смена сохраняет слот и готовит тот же VPS после подтверждения', async () => {
  const w = await world('scheduled-ssh-approval', { fakeAge: true, requireApproval: true });
  const at = w.now() + 20 * 3600000;
  w.state.set('startedAt', w.now());
  w.plannedState.set('job', { at, anchor: w.now(), key: rotationKey(w.config, w.state), phase: 'preparing' });
  const result = await w.migration.migrate({ automatic: true, planned: { stage: 'prepare', at } });
  assert.equal(result.awaitingSsh, true);
  const waiting = w.handover.get('ssh');
  const blob = Buffer.concat([Buffer.from('0000000b7373682d6564323535313900000020', 'hex'), Buffer.alloc(32, 8)]);
  w.makeTrust().approve('zomro', waiting.server.id, `ssh-ed25519 ${blob.toString('base64')}`);
  assert.equal((await w.createWorker().migrate({ resumeSsh: waiting.operationId })).prepared, true);
  assert.equal(w.plannedState.get('job').phase, 'prepared');
  assert.equal(w.plannedState.get('job').at, at);
  assert.equal(w.log.orders.length, 1);
  assert.deepEqual(w.log.freezes, []);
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

test('расписание: повтор DNS-сбоя до заказа ограничен, заказ не отправляется', async () => {
  const w = await world('scheduled-dns-retry', { fakeAge: true });
  const at = w.now() + 20 * 3600000;
  w.state.set('startedAt', w.now());
  w.plannedState.set('job', { at, key: rotationKey(w.config, w.state) });
  const dnsError = new ZomroError('сбой DNS', { code: 'EAI_AGAIN' });
  w.cloud.balance = async () => { throw dnsError; };
  const prepare = () => {
    w.plannedState.set('job', { ...w.plannedState.get('job'), phase: 'preparing' });
    return w.createWorker().migrate({ automatic: true, planned: { stage: 'prepare', at } });
  };
  for (const minutes of [5, 15, 30]) {
    const delay = minutes * 60000;
    const retryAt = w.now() + delay;
    assert.deepEqual(await prepare(), { ok: false, retryAt });
    assert.equal(w.plannedState.get('job').phase, 'retry');
    assert.equal(w.plannedState.get('job').retryAt, retryAt);
    assert.equal(existsSync(join(w.dataDir, 'migration.lock')), false);
    await w.wait(delay);
  }
  await assert.rejects(prepare(), /ни один хостер не дал сервер/);
  assert.equal(w.plannedState.get('job').phase, 'failed');
  assert.deepEqual(w.log.orders, []);
  assert.deepEqual(w.orders.list(), []);
  assert.deepEqual(w.log.freezes, []);
});

test('расписание: DNS-сбой во время отправки заказа сохраняет запись и не назначает повтор', async () => {
  const w = await world('scheduled-order-dns', { fakeAge: true });
  const at = w.now() + 20 * 3600000;
  w.state.set('startedAt', w.now());
  w.plannedState.set('job', { at, key: rotationKey(w.config, w.state), phase: 'preparing' });
  w.cloud.order = async (options) => {
    w.log.orders.push(options);
    throw new ZomroError('сбой DNS', { code: 'EAI_AGAIN' });
  };
  await assert.rejects(w.createWorker().migrate({ automatic: true, planned: { stage: 'prepare', at } }), /итог заказа.*неизвестен/);
  assert.equal(w.log.orders.length, 1);
  assert.equal(w.orders.list()[0].name, w.log.orders[0].name);
  assert.equal(w.plannedState.get('job').phase, 'failed');
  assert.equal(w.plannedState.get('job').retryAt, undefined);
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
  assert.equal(w.handover.get('pending').server.ip, NEW_IP);
  assert.equal(w.handover.get('pending').dnsState, 'accepted');
  await assert.rejects(w.createWorker().confirm({ ip: NEW_IP }), /не подтвердили нужный VPS/);
});

test('переезд: сбой бэкапа сохраняет оба VPS и запрещает новый заказ до подтверждения', async () => {
  const w = await world('hold-after-backup-failure', { fakeAge: true, oldOurs: true });
  w.backups.pull = async () => ({ ok: false, error: 'не читается' });
  await assert.rejects(w.migration.migrate({ automatic: true }), /не получен бэкап/);
  const held = w.handover.get('pending');
  const planned = createPlannedRotation({ config: w.config, state: w.state, storage: w.plannedState, orders: w.orders, now: w.now });
  assert.ok(planned.protects('zomro', held.previous));
  assert.ok(planned.protects('zomro', held.server));
  assert.ok(!planned.protects('aeza', held.previous));
  await assert.rejects(w.createWorker().migrate(), /ждёт подтверждения/);
  assert.deepEqual(w.handover.get('pending'), held);
  assert.equal(w.log.orders.length, 1);
  await assert.rejects(w.createWorker().confirm({ ip: NEW_IP }), /не получен бэкап/);
  assert.deepEqual(w.orders.list(), []);
});

test('уборка: прежний VPS ждёт подтверждения и свежей проверки рабочего VPS', async () => {
  const w = await world('retirement-after-confirmation', { fakeAge: true, oldOurs: true });
  const old = (await w.cloud.servers())[0];
  w.orders.track(old.name, { purpose: 'old', provider: 'zomro', id: old.id, until: w.now() - 1 });
  const planned = createPlannedRotation({ config: w.config, state: w.state, storage: w.plannedState, orders: w.orders, now: w.now });
  const sweep = () => w.orders.sweep({ cloud: w.cloud, notify: () => {}, protects: planned.protects, retirementReady: planned.retirementReady });
  assert.deepEqual((await sweep()).waiting, [old.name]);
  await w.migration.migrate();
  await w.wait(60000);
  const confirmedAt = w.now();
  await w.createWorker().confirm({ ip: NEW_IP });
  const [entry] = w.orders.list();
  assert.equal(entry.confirmedAt, confirmedAt);
  assert.equal(entry.until, confirmedAt + 2 * 3600000);
  await w.wait(entry.until - w.now());
  assert.deepEqual((await sweep()).waiting, [old.name]);
  w.state.set('monitor', { status: 'up', ip: NEW_IP, checkedAt: w.now() });
  assert.deepEqual((await sweep()).removed, [old.name]);
});

test('проверка переезда: HTTPS подключается к IP нового VPS с TLS-именем портала', async () => {
  const { createMonitor } = await import('../src/monitor.js');
  const config = { portalHost: 'portal.example' };
  let resolved = OLD_IP;
  let calls = 0;
  const monitor = createMonitor({
    config,
    lookup: async () => ({ address: resolved }),
    get(options, receive) {
      calls += 1;
      assert.equal(options.hostname, NEW_IP);
      assert.equal(options.servername, config.portalHost);
      assert.equal(options.headers.Host, config.portalHost);
      receive(Object.assign(Readable.from([Buffer.from('{"ok":true}')]), { statusCode: 200 }));
      return new EventEmitter();
    }
  });
  assert.equal((await monitor.probeServer(NEW_IP)).ok, false);
  assert.equal(calls, 0);
  resolved = NEW_IP;
  assert.deepEqual(await monitor.probeServer(NEW_IP), { ok: true, ip: NEW_IP });
  assert.equal(calls, 1);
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
  assert.match(w.log.root[at(/--finish/)].script, /--finish --backup-public-key-file .*\/backup\.pub --backup-signing-key-file .*\/backup\.signer --key-file .*\/key --caddy .*\/caddy\.tar\.gz\.age .*\/backup\.tar\.gz\.age/);
  assert.match(w.log.root.at(-1).script, /sed -i '\/family-vpn-dispatcher-migration\/d' \/root\/\.ssh\/authorized_keys/, 'ключ диспетчера у root убран');
  assert.equal(w.log.freezes.length, 1, 'заморожен напрямую с первого раза');

  // пароль root — только через SSHPASS, не в аргументах
  for (const c of w.log.root) {
    assert.equal(c.password, 'RootPassw0rdFromOrder123');
    assert.ok(!c.args.join(' ').includes('RootPassw0rd'));
  }

  // на сервер — перешифрованный разовым ключом бэкап: открывается им, а ключ — не ключ диспетчера
  const up = uploads(w.log);
  assert.deepEqual(up.map(([n]) => n), ['backup.tar.gz.age', 'key', 'backup.pub', 'backup.tar.gz.age', 'caddy.tar.gz.age', 'key', 'backup.pub', 'backup.signer']);
  const dispatcherKey = readFileSync(w.keys.ageFile, 'utf8');
  const [, firstKey] = up[1];
  const [, finalKey] = up[5];
  assert.ok(!dispatcherKey.includes(firstKey.toString().trim()), 'закрытый ключ диспетчера на сервер не уходит');
  assert.notEqual(firstKey.toString(), finalKey.toString(), 'для каждого шага — свой разовый ключ');
  assert.deepEqual(open(firstKey.toString(), up[0][1]).stdout, w.plainLatest, '--prepare — с последним часовым бэкапом');
  assert.deepEqual(open(finalKey.toString(), up[3][1]).stdout, w.plainFinal, '--finish — с финальным бэкапом заморозки');
  assert.equal(open(finalKey.toString(), up[4][1]).stdout.toString(), 'CADDY-CERTS');
  assert.equal(up[7][1].toString(), trustEnv.BACKUP_SIGNING_KEY);

  // итог: рабочий сервер не в учёте брошенных, расписание отсчитывается от этого переезда
  assert.deepEqual(w.orders.list(), []);
  await w.createWorker().confirm({ ip: NEW_IP });
  assert.equal(w.state.get('rotation').server.ip, NEW_IP);
  assert.equal(w.state.get('migration').phase, 'done');
  assert.equal(w.log.trusted, 1, 'старый ключ SSH забыт');
  assert.equal(existsSync(join(w.dataDir, 'migration.lock')), false);
  assert.match(readFileSync(join(w.dataDir, 'servers', 'family-vpn-20261114-0900.json'), 'utf8'), /RootPassw0rdFromOrder123/, 'пароль root нового сервера сохранён');
  // прежний сервер создан не диспетчером — не удаляется, только сообщение
  assert.deepEqual(w.log.removed, []);
  assert.match(w.log.notes.at(-1), /Новый VPS .*203\.0\.113\.9.* подтверждён\. Прежний VPS оставлен оператору/);
});

test('переезд: выбранный тариф распродан — заказ следующего по цене в том же дата-центре; распродано всё — заказа нет', { skip: !HAS_TOOLS && 'нет age' }, async () => {
  let w = await world('tariff-ok', { soldout: [] });
  await w.migration.migrate();
  assert.deepEqual(Object.keys(w.log.orders[0]), ['name'], 'выбранный можно — заказ как раньше');

  w = await world('tariff-next', { soldout: [w.config.zomro.pricelist] });
  const r = await w.migration.migrate();
  assert.equal(r.ok, true, w.log.out.join('\n'));
  assert.equal(w.log.orders[0].pricelist, '8100');
  assert.equal(w.log.orders[0].os, 'os-8100');
  assert.ok(w.log.out.some((l) => /Выбранный тариф у Zomro сейчас заказать нельзя \(T\d+ \(0\.36 EUR за день\) — распродан\) — заказываю T8100 \(0\.4 EUR за день\)/.test(l)), w.log.out.join('\n'));
  assert.ok(w.log.notes.some((n) => /ℹ️ Тариф у Zomro сейчас заказать нельзя[\s\S]*беру T8100, 0\.4 EUR за день/.test(n)));

  w = await world('tariff-none', { soldout: [w.config.zomro.pricelist, '8100', '7920'] });
  await assert.rejects(w.migration.migrate(), /ни один хостер не дал сервер — Zomro: в дата-центре Netherlands-3 сейчас нельзя заказать ни один тариф/);
  assert.equal(w.log.orders.length, 0, 'ничего не заказано — деньги и 90 минут не потрачены');
});

test('переезд: старый сервер свой — удаляется через MIGRATE_KEEP_OLD_H часов', { skip: !HAS_TOOLS && 'нет age' }, async () => {
  const w = await world('old-ours', { oldOurs: true });
  await w.migration.migrate();
  assert.deepEqual(w.orders.list(), []);
  await w.createWorker().confirm({ ip: NEW_IP });
  const [entry] = w.orders.list();
  assert.equal(entry.name, 'family-vpn-20261111-0100');
  assert.equal(entry.until - entry.orderedAt, 2 * 3600000);
  assert.match(w.log.notes.at(-1), /Прежний VPS сохраняется ещё 2 ч/);
});

test('переезд: из РФ старый сервер закрыт — заморозка через новый сервер', { skip: !HAS_TOOLS && 'нет age' }, async () => {
  const w = await world('blocked', { probe: 'down', freeze: 'proxy' });
  await w.migration.migrate({ reason: 'аварийно' });
  assert.equal(w.log.freezes.length, 2);
  assert.match(w.log.freezes[1].proxy, /^ssh .* -W %h:%p root@203\.0\.113\.9$/);
  assert.match(w.log.freezes[1].proxy, /-i \S+[\\/]ssh[\\/]id_ed25519/, 'ключом диспетчера');
  assert.ok(uploads(w.log).some(([n]) => n === 'caddy.tar.gz.age'), 'сертификаты со старого — через новый сервер');
});

test('переезд: старый сервер мёртв совсем — с последнего бэкапа, без сертификатов', { skip: !HAS_TOOLS && 'нет age' }, async () => {
  const w = await world('dead', { probe: 'down', freeze: 'none' });
  const r = await w.migration.migrate({ reason: 'аварийно' });
  assert.equal(r.ok, true);
  const finish = w.log.root.find((c) => /--finish/.test(c.script)).script;
  assert.ok(!finish.includes('--caddy'));
  const up = uploads(w.log);
  assert.deepEqual(up.map(([n]) => n), ['backup.tar.gz.age', 'key', 'backup.pub', 'backup.tar.gz.age', 'key', 'backup.pub', 'backup.signer']);
  assert.deepEqual(open(up[4][1].toString(), up[3][1]).stdout, w.plainLatest);
  assert.ok(w.log.notes.some((t) => /Старый сервер не отвечает ни из РФ, ни из-за рубежа — переезжаю с последнего бэкапа/.test(t)));
});

test('переезд: старый доступен из РФ, но не замораживается — стоп, чтобы не было двух ботов', { skip: !HAS_TOOLS && 'нет age' }, async () => {
  const w = await world('no-freeze', { freeze: 'none' });
  await assert.rejects(w.migration.migrate(), /не замораживается — переезд остановлен/);
  assert.ok(!w.log.root.some((c) => /--finish/.test(c.script)));
  assert.deepEqual(w.log.removed, ['7300001'], 'новый сервер удалён');
  assert.equal(w.log.unfreezes.length, 1, 'проверен возврат после возможной заморозки');
});

test('аварийный переезд: старый снимок, неизвестная дата и дата в будущем останавливают заказ', async () => {
  for (const [name, backupAge] of [['old', 181 * 60000], ['unknown', null], ['future', -60000]]) {
    const w = await world(`backup-age-${name}`, { fakeAge: true, backupAge });
    await assert.rejects(w.migration.migrate({ automatic: true }), /восстановление с последнего бэкапа остановлено/);
    assert.deepEqual(w.log.orders, []);
    assert.deepEqual(w.log.freezes, []);
  }
});

test('аварийный переезд: снимок может устареть во время подготовки VPS', async () => {
  const w = await world('backup-age-during-order', { fakeAge: true, probe: 'down', freeze: 'none', backupAge: 179 * 60000 });
  const order = w.cloud.order;
  w.cloud.order = async (options) => {
    await w.wait(2 * 60000);
    return order(options);
  };
  await assert.rejects(w.migration.migrate({ automatic: true }), /восстановление с последнего бэкапа остановлено/);
  assert.equal(w.log.orders.length, 1);
  assert.ok(!w.log.root.some((c) => /--finish/.test(c.script)));
});

test('переезд: ручное подтверждение допускает старый снимок и сообщает его возраст', async () => {
  const opts = { fakeAge: true, probe: 'down', freeze: 'none', backupAge: 4 * 3600000 };
  const rejected = await world('backup-age-manual-without-confirmation', opts);
  await assert.rejects(rejected.migration.migrate(), /--allow-stale-backup/);
  assert.ok(!rejected.log.root.some((c) => /--finish/.test(c.script)));
  const confirmed = await world('backup-age-manual-confirmed', opts);
  assert.equal((await confirmed.migration.migrate({ allowStaleBackup: true })).awaitingConfirmation, true);
  assert.ok(confirmed.log.notes.some((line) => /снимок от .*прошло 4 ч.*оператор подтвердил.*сверьте платежи/.test(line)));
});

test('аварийный переезд: ошибка финального архива не считается отсутствием связи со старым VPS', async () => {
  const w = await world('broken-archive', { fakeAge: true, probe: 'down', freeze: 'broken-archive' });
  await assert.rejects(w.migration.migrate({ automatic: true }), /итог заморозки неизвестен/);
  assert.ok(!w.log.root.some((c) => /--finish/.test(c.script)));
  assert.deepEqual(w.log.removed, []);
  assert.equal(w.handover.get('pending').freezeState, 'requested');
});

test('переезд: SSH оборвался во время переключения, повтор и откат остановлены', async () => {
  const w = await world('cutover-disconnect', {
    fakeAge: true,
    ssh: (script) => /--finish/.test(script)
      ? { code: 255, stdout: Buffer.alloc(0), stderr: `Connection closed by ${NEW_IP} port 22` }
      : undefined
  });
  await assert.rejects(w.migration.migrate(), /код 255/);
  assert.equal(w.log.root.filter(({ script }) => /--finish/.test(script)).length, 1);
  assert.deepEqual(w.log.unfreezes, []);
  assert.deepEqual(w.log.removed, []);
  assert.equal(w.handover.get('pending').dnsState, 'unknown');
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
const OPERATION_TIMEOUT = { ...REFUSED, stderr: `ssh: connect to host ${NEW_IP} port 22: Operation timed out\n` };

test('аварийный переезд: Operation timed out при установке ключа повторяется на том же VPS', async () => {
  let attempts = 0;
  const w = await world('bootstrap-operation-timeout', {
    fakeAge: true, probe: 'down', freeze: 'none',
    ssh: (script) => script.includes('chmod 600 /root/.ssh/authorized_keys') && ++attempts === 1 ? OPERATION_TIMEOUT : undefined
  });
  const result = await w.migration.migrate({ automatic: true, reason: 'аварийный' });
  assert.equal(result.ok, true);
  assert.equal(attempts, 2);
  assert.equal(w.log.orders.length, 1);
  assert.deepEqual(w.log.removed, []);
  assert.ok(w.log.out.some((line) => /Operation timed out.*повторяю/.test(line)));
});

test('переезд: Operation timed out разрешает повтор переключения до отправки команды', async () => {
  let attempts = 0;
  const w = await world('finish-operation-timeout', {
    fakeAge: true,
    ssh: (script) => /restore\.sh --finish/.test(script) && ++attempts === 1 ? OPERATION_TIMEOUT : undefined
  });
  const result = await w.migration.migrate();
  assert.equal(result.ok, true);
  assert.equal(attempts, 2);
  assert.deepEqual(w.log.unfreezes, []);
});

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

test('переезд: полный вывод проверки SSH сохранён до удаления VPS', async () => {
  const detail = 'Connection timed out during banner exchange';
  const summary = `Connection to ${NEW_IP} port 22 timed out`;
  const failure = { code: 255, stdout: Buffer.alloc(0), stderr: `${detail}\n${summary}\n` };
  const w = await world('ssh-readiness-timeout', {
    fakeAge: true,
    ssh: (script) => (/cloud-init status --wait/.test(script) ? failure : undefined)
  });
  const file = join(w.dataDir, 'migration', 'last-failure.log');
  const removeWhenReady = w.cloud.removeWhenReady;
  let savedAtRemoval;
  w.cloud.removeWhenReady = async (id) => {
    savedAtRemoval = readFileSync(file, 'utf8');
    return removeWhenReady(id);
  };

  await assert.rejects(w.migration.migrate(), /SSH так и не заработал/);
  assert.deepEqual(w.log.removed, ['7300001']);
  assert.ok(savedAtRemoval.includes(`проверка готовности SSH на ${NEW_IP}: код 255`));
  assert.ok(savedAtRemoval.includes(`${detail}\n${summary}\n`));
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
  assert.match(w.log.notes.at(-1), /Переезд требует проверки DNS и работы портала[\s\S]*Оба VPS сохранены/);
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
