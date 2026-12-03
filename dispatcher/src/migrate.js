import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { tcpOpen } from './zomroTest.js';
import { serverName } from './cloud.js';
import { stopper, CancelledError } from './cancel.js';
import { chooseTariff } from './tariffPick.js';
import { rotationKey } from './plannedRotation.js';
import { msk, span } from './schedule.js';
import { createState, withStateLock } from './state.js';
import { createHostTrust, sshHostOptions } from './hostTrust.js';

// Переезд на новый сервер (docs/PLAN.md, раздел 15, этапы 5–7). Один и тот же порядок и для
// переезда по команде, и для плановой смены, и для аварии:
//
//   1. заказать сервер у Zomro, дождаться сборки и SSH: порт 22 открыт, root входит по паролю,
//      cloud-init закончил первую настройку (сразу после сборки сервер ещё может перезагрузиться);
//   2. подготовить его заранее — restore.sh --prepare с последним бэкапом: программы, фаервол,
//      AmneziaWG с прежними ключами. Портал, бот и имена DuckDNS пока на старом сервере;
//   3. заморозить старый (freeze): бот, оплаты, сторож DuckDNS и сайт останавливаются, VPN
//      работает; приходит финальный бэкап и сертификаты Caddy. Из РФ старый сервер может быть
//      уже недоступен — тогда диспетчер идёт к нему через новый сервер (из-за рубежа он виден);
//      если старый мёртв совсем — переезд с последнего бэкапа (данные за последний час могут
//      потеряться);
//   4. restore.sh --finish на новом: база, портал, имена DuckDNS, Caddy с прежними сертификатами;
//   5. проверить из РФ: имя ведёт на новый IP, портал отвечает; забыть старый ключ SSH, забрать
//      бэкап уже с нового;
//   6. старый сервер — в учёт на удаление через MIGRATE_KEEP_OLD_H часов (семья успевает
//      переподключиться). Чужой сервер (не family-vpn-…) диспетчер не удаляет — только сообщает.
//
// Что-то сломалось до переноса имён — откат: старый размораживается, новый удаляется. После
// переноса имён откатывать нечего: имена уже на новом — только громкое сообщение.
//
// Бэкап на новый сервер уходит перешифрованным разовым ключом age: закрытый ключ диспетчера
// сервер не видит. Пароль root нового сервера — в томе данных (servers/), только для root.

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const MARK = 'family-vpn-dispatcher-migration';
const PLANNED_DNS_RETRY_DELAYS = [5 * MIN, 15 * MIN, 30 * MIN];

class MigrationError extends Error {}
class OrderPreflightDnsError extends MigrationError {}
const dnsNames = (output) => /^DNS_NAMES ([\w.-]+) ([\w.-]+)\r?$/m.exec(output);
const dnsPhase = (output) => [...output.matchAll(/^DNS_PHASE (before-request|requested|accepted)\r?$/gm)].at(-1)?.[1];

const NAMES = { zomro: 'Zomro', aeza: 'Aeza' };

function createMigration({ config, keys, state, plannedState, handover = createState(config.dataDir, 'handover.json'), clouds = {}, backups, monitor, orders, notify, run, lookup, now = () => Date.now(), wait = sleep, tcp = tcpOpen, out = console.log, cancel = null, hostTrust = createHostTrust(config.dataDir, { now }) }) {
  const dir = join(config.dataDir, 'migration');
  const failureLog = join(dir, 'last-failure.log');
  const lockFile = join(config.dataDir, 'migration.lock');
  const started = now();
  let lease = null;
  const elapsed = () => `${Math.max(1, Math.round((now() - started) / MIN))} мин`;
  const say = (line) => out(`[${new Date(now()).toISOString().slice(11, 16)} UTC] ${line}`);

  // --- одновременно — только один переезд ---
  function lock({ newMigration = false, resumeSsh = null } = {}) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    withStateLock(config.dataDir, () => {
      if (newMigration && handover.get('pending')) {
        throw new MigrationError('предыдущий переезд ждёт подтверждения: migrate-status');
      }
      if (newMigration && (handover.get('ssh')?.operationId ?? null) !== resumeSsh) {
        throw new MigrationError('уже есть VPS, ожидающий проверки SSH: migrate-status');
      }
      const candidate = { kind: 'migration', owner: randomUUID(), pid: process.pid, at: now() };
      try {
        writeFileSync(lockFile, `${JSON.stringify(candidate)}\n`, { flag: 'wx', mode: 0o600 });
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        const age = Math.max(0, now() - statSync(lockFile).mtimeMs);
        throw new MigrationError(`Переезд уже идёт или занята выкладка (замок: ${Math.round(age / MIN)} мин) — посмотрите migrate-status`);
      }
      lease = candidate;
    });
  }

  function ownsLock() {
    if (!lease) return false;
    try {
      return JSON.parse(readFileSync(lockFile, 'utf8')).owner === lease.owner;
    } catch (err) {
      if (err.code === 'ENOENT') return false;
      throw err;
    }
  }

  const touch = () => withStateLock(config.dataDir, () => {
    if (!ownsLock()) throw new MigrationError('замок этого переезда утрачен');
    const tmp = `${lockFile}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ ...lease, at: now() })}\n`, { mode: 0o600 });
    renameSync(tmp, lockFile);
  });
  const unlock = () => withStateLock(config.dataDir, () => {
    if (ownsLock()) rmSync(lockFile);
    lease = null;
  });

  // ход переезда — для migrate-status и меню
  function phase(name, extra = {}) {
    withStateLock(config.dataDir, () => {
      touch();
      state.update('migration', (current) => ({ ...current, ...extra, phase: name, updatedAt: now() }));
    });
  }

  // --- новый сервер: root по паролю, заданному при заказе ---
  function pinnedHost(server) {
    const pin = hostTrust.verified(server);
    if (!pin) throw new MigrationError(hostTrust.instruction(server));
    return pin;
  }

  function rootSsh(server, script, { input = null, timeoutMs = 10 * MIN } = {}) {
    const pin = pinnedHost(server);
    return run('sshpass', [
      '-e', 'ssh', '-F', '/dev/null',
      ...sshHostOptions(pin.file),
      '-o', 'PubkeyAuthentication=no',
      '-o', 'ConnectTimeout=20',
      '-o', 'ServerAliveInterval=15',
      `root@${server.ip}`, script
    ], { env: { ...process.env, SSHPASS: server.password }, input, timeoutMs });
  }

  // ssh упал, не дойдя до команды: сервер не принял соединение. У нового сервера так бывает в первые
  // минуты — первая загрузка образа кончается перезагрузкой или перезапуском sshd (cloud-init ставит
  // обновления). Команда при этом не выполнялась — повторить её можно, не боясь сделать дважды.
  const UNREACHABLE = /connect to host \S+ port \d+: (Connection refused|(?:Connection|Operation) timed out|No route to host|Network is unreachable)|kex_exchange_identification|ssh_exchange_identification|Connection (reset|closed) by \S+ port \d+|Connection timed out during banner exchange/i;
  const unreachable = (res) => res.code === 255 && UNREACHABLE.test(String(res.stderr ?? ''));
  const beforeSshCommand = (res) => res.code === 255 && !res.timedOut && !res.stdout?.length &&
    /^(?:ssh: connect to host \S+ port \d+: (?:Connection refused|(?:Connection|Operation) timed out|No route to host|Network is unreachable)|(?:kex_exchange_identification|ssh_exchange_identification): .+|Connection timed out during banner exchange)\r?$/im.test(String(res.stderr ?? ''));
  const why = (res) => String(res.stderr ?? '').trim().split('\n').filter(Boolean).at(-1) ?? `код ${res.code}`;
  const reconnectMs = (server) => config[server.provider]?.sshTimeout ?? 15 * MIN;

  // ждать, пока порт 22 снова откроется, и ещё немного — чтобы sshd успел подняться целиком
  async function waitPort(server, deadline) {
    await wait(15000);
    while (!(await tcp(server.ip, 22))) {
      if (now() >= deadline) return false;
      await wait(10000);
    }
    await wait(15000);
    return true;
  }

  // rootSsh, но сервер, не принявший соединение, получает время до reconnectMs: ждём порт 22 и
  // повторяем. Сбой самой команды (код не 255 или обрыв посреди работы) не повторяется.
  async function rootSshRetry(server, script, { onlyBeforeCommand = false, ...options } = {}) {
    const deadline = now() + reconnectMs(server);
    const retryable = onlyBeforeCommand ? beforeSshCommand : unreachable;
    for (;;) {
      const res = await rootSsh(server, script, options);
      if (!retryable(res) || now() >= deadline) return res;
      say(`  SSH ${server.ip} не принял соединение (${why(res)}) — жду, пока сервер поднимется, и повторяю`);
      touch();
      if (!(await waitPort(server, deadline)) || now() >= deadline) return res;
    }
  }

  // Сохраняем вывод на диспетчере до того, как новый VPS будет удалён при откате.
  function recordSshFailure(server, what, res) {
    const lines = `${res.stdout}\n${res.stderr}`.split('\n').map((line) => line.trimEnd()).filter(Boolean);
    try {
      writeFileSync(failureLog, `${new Date(now()).toISOString()} ${what} на ${server.ip}: код ${res.code}${res.timedOut ? ' (не уложилось во время)' : ''}\n${lines.join('\n')}\n`, { mode: 0o600 });
    } catch {
      // Даже при ошибке записи причина останется в сообщении о сбое.
    }
    return lines;
  }

  // Порт 22 открылся — это ещё не готовность: сервер может тут же перезагрузиться или перезапустить
  // sshd. Готов — когда пускает root по паролю и cloud-init (если есть) закончил первую настройку.
  async function settle(server, deadline) {
    const check = 'if command -v cloud-init >/dev/null 2>&1; then timeout 900 cloud-init status --wait >/dev/null 2>&1 || true; fi; uptime';
    for (;;) {
      const res = await rootSsh(server, check, { timeoutMs: 16 * MIN });
      if (res.code === 0) return;
      if (now() >= deadline) {
        recordSshFailure(server, 'проверка готовности SSH', res);
        throw new MigrationError(`на новом сервере ${server.ip} SSH так и не заработал (${res.timedOut ? 'не уложилось во время' : why(res)})`);
      }
      say(`  SSH ${server.ip} ещё не готов (${res.timedOut ? 'не уложилось во время' : why(res)}) — жду`);
      touch();
      await waitPort(server, deadline);
    }
  }

  async function root(server, script, what, options) {
    const res = await rootSshRetry(server, script, options);
    if (res.code !== 0) {
      const lines = recordSshFailure(server, what, res);
      // В сообщение — последние строки без отступа в 4 пробела: так restore.sh печатает состояние
      // контейнеров и их журналы, а сама ошибка docker и «✗ Остановка…» — без отступа.
      const tail = lines.filter((l) => !/^ {4}/.test(l)).slice(-6).join('\n');
      const more = lines.some((l) => /^ {4}/.test(l)) ? `\nСостояние контейнеров и журналы — в ${failureLog} на диспетчере` : '';
      const err = new MigrationError(`${what}: ${res.timedOut ? 'не уложилось во время' : `код ${res.code}`}${tail ? `\n${tail}` : ''}${more}`);
      const stdout = String(res.stdout ?? '');
      err.exitCode = res.timedOut ? null : res.code;
      err.commandNotStarted = beforeSshCommand(res);
      err.dnsPhase = dnsPhase(stdout);
      err.dnsNames = dnsNames(stdout);
      throw err;
    }
    return res.stdout.toString();
  }

  // До старого сервера через новый: ключ диспетчера, который на время переезда лежит у root
  // нового сервера. Сама команда на старом — та же, что напрямую (dispatcher-command.sh).
  const proxyArg = (arg) => /^[a-z0-9@_%/=.:-]+$/i.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'";
  const viaNew = (server) => [
    'ssh', '-F', '/dev/null', '-i', keys.sshFile, '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
    ...sshHostOptions(pinnedHost(server).file), '-o', 'ConnectTimeout=20', '-W', '%h:%p', `root@${server.ip}`
  ].map(proxyArg).join(' ');

  // Бэкап и сертификаты — перешифровать разовым ключом: на сервер уходит он, а не ключ диспетчера
  async function reseal(files) {
    const gen = await run('age-keygen', [], { timeoutMs: 30000 });
    const secret = gen.stdout.toString().match(/AGE-SECRET-KEY-1[0-9A-Z]+/)?.[0];
    if (!secret) throw new MigrationError(`age-keygen не создал ключ: ${gen.stderr.trim()}`);
    const pub = (await run('age-keygen', ['-y'], { input: Buffer.from(`${secret}\n`), timeoutMs: 30000 })).stdout.toString().trim();
    if (!/^age1[a-z0-9]+$/.test(pub)) throw new MigrationError('age-keygen -y не дал открытый ключ');
    const sealed = {};
    for (const [name, data] of Object.entries(files)) {
      const plain = await run('age', ['-d', '-i', keys.ageFile], { input: data, timeoutMs: 120000 });
      if (plain.code !== 0) throw new MigrationError(`${name} не расшифровывается ключом диспетчера`);
      const enc = await run('age', ['-r', pub], { input: plain.stdout, timeoutMs: 120000 });
      if (enc.code !== 0) throw new MigrationError(`${name} не зашифровался разовым ключом`);
      sealed[name] = enc.stdout;
    }
    return { key: `${secret}\n`, files: sealed };
  }

  const WORK = '/root/family-vpn-migrate';
  async function upload(server, name, data) {
    await root(server, `install -d -m 700 ${WORK} && cat > ${WORK}/${name} && chmod 600 ${WORK}/${name}`, `передача ${name}`, { input: data, timeoutMs: 10 * MIN });
  }

  async function restore(server, mode, sealed, beforeRun = () => {}) {
    for (const [name, data] of Object.entries(sealed.files)) await upload(server, name, data);
    await upload(server, 'key', Buffer.from(sealed.key));
    await upload(server, 'backup.pub', Buffer.from(config.backupTrust.publicKey));
    let signer = '';
    if (mode === '--finish') {
      await upload(server, 'backup.signer', Buffer.from(config.backupTrust.signingKey));
      signer = ` --backup-signing-key-file ${WORK}/backup.signer`;
    }
    const caddy = sealed.files['caddy.tar.gz.age'] ? `--caddy ${WORK}/caddy.tar.gz.age ` : '';
    beforeRun();
    const output = await root(server, `NO_COLOR=1 bash /root/sub-website/server/scripts/restore.sh ${mode} --backup-public-key-file ${WORK}/backup.pub${signer} --key-file ${WORK}/key ${caddy}${WORK}/backup.tar.gz.age; code=$?; rm -rf ${WORK}; exit $code`, `restore.sh ${mode}`, {
      timeoutMs: 45 * MIN, onlyBeforeCommand: mode === '--finish'
    });
    for (const line of output.split('\n').filter((l) => /✓|⚠|✗|▶/.test(l)).slice(-12)) say(`  ${line.trim()}`);
    return output;
  }

  async function bootstrap(server) {
    // ключ диспетчера — root нового сервера на время переезда: через него — до старого сервера
    await root(server, `install -d -m 700 /root/.ssh && sed -i '/${MARK}/d' /root/.ssh/authorized_keys 2>/dev/null; printf '%s ${MARK}\\n' "$(cat)" >> /root/.ssh/authorized_keys && chmod 600 /root/.ssh/authorized_keys`, 'ключ диспетчера на новом сервере', { input: Buffer.from(keys.sshPublic.split(' ').slice(0, 2).join(' ')) });
    await root(server, [
      'set -e',
      'export DEBIAN_FRONTEND=noninteractive',
      'command -v git >/dev/null || { apt-get update -qq && apt-get install -y -qq git >/dev/null; }',
      `if [ -d /root/sub-website/.git ]; then git -C /root/sub-website fetch -q --depth 1 origin ${config.migration.repoRef} && git -C /root/sub-website checkout -q FETCH_HEAD; else git clone -q --depth 1 --branch ${config.migration.repoRef} ${config.migration.repoUrl} /root/sub-website; fi`,
      'git -C /root/sub-website log --oneline -1'
    ].join('\n'), 'код проекта на новом сервере', { timeoutMs: 15 * MIN });
  }

  function saveServer(server) {
    const servers = join(config.dataDir, 'servers');
    mkdirSync(servers, { recursive: true, mode: 0o700 });
    writeFileSync(join(servers, `${server.name}.json`), `${JSON.stringify({ id: server.id, name: server.name, ip: server.ip, password: server.password, createdAt: now() })}\n`, { mode: 0o600 });
  }

  async function resolves(host = config.portalHost) {
    try {
      return (await lookup(host)).address;
    } catch {
      return null;
    }
  }

  const identity = ({ id, name, ip, provider }) => ({ id, name, ip, provider });

  function checkRecoveryBackup(backup, allowStaleBackup) {
    const age = Number.isFinite(backup.createdAt) ? now() - backup.createdAt : -1;
    const description = age >= 0 ? `снимок от ${msk(backup.createdAt)} (прошло ${span(age)})` : 'возраст снимка неизвестен';
    if (age >= 0 && age <= config.migration.maxBackupAge) return description;

    const limit = config.migration.maxBackupAge / MIN;
    if (!allowStaleBackup) {
      throw new MigrationError(`восстановление с последнего бэкапа остановлено: ${description}, допустимо ${limit} мин. После проверки снимка ручной запуск: migrate --yes --allow-stale-backup.`);
    }
    return `${description}, оператор подтвердил восстановление за пределами ${limit} мин`;
  }

  async function checkNamesAndPortal(vpnHost, ip) {
    const seen = await monitor.probeServer(ip);
    return seen.ok && seen.ip === ip && (await resolves(vpnHost)) === ip;
  }

  async function verifyBackup(vpnHost, ip, pin = null) {
    const pulled = await backups.pull({ targetIp: ip, knownHostFile: pin?.file ?? null });
    if (!pulled.ok) throw new MigrationError(`не получен бэкап с подтверждаемого VPS: ${pulled.error}`);
    if (!(await checkNamesAndPortal(vpnHost, ip))) throw new MigrationError('имена или портал изменились во время получения бэкапа');
  }

  async function confirm({ ip, vpnHost: suppliedHost = null }) {
    lock();
    try {
      const pending = handover.get('pending');
      if (!pending) throw new MigrationError('нет переезда, ожидающего подтверждения');
      const { server, previous, slot } = pending;
      const rollback = ip === previous?.ip;
      if (!ip || (!rollback && ip !== server.ip)) throw new MigrationError('IP должен совпадать с адресом нового или прежнего VPS из migrate-status');
      const vpnHost = pending.vpnHost ?? suppliedHost;
      if (!vpnHost || !/^[\w.-]+\.[\w.-]+$/.test(vpnHost) || (suppliedHost && suppliedHost !== vpnHost)) {
        throw new MigrationError('проверьте имя VPN и при необходимости укажите его через --vpn-host ИМЯ');
      }
      if (!(await checkNamesAndPortal(vpnHost, ip))) throw new MigrationError('портал и имя VPN не подтвердили нужный VPS');
      if (!rollback && !hostTrust.verified(server)) {
        hostTrust.request(server, now() + 2 * HOUR);
        throw new MigrationError(hostTrust.instruction(server));
      }
      const pin = rollback ? null : pinnedHost(server);
      await verifyBackup(vpnHost, ip, pin);

      const confirmedAt = now();
      const job = slot == null ? null : plannedState?.get('job');
      const matchesSlot = job?.at === slot && job?.server?.id === server.id && job?.server?.provider === server.provider;
      if (rollback) {
        const retirement = orders.list().find((entry) => entry.purpose === 'old' && entry.id === previous.id && entry.provider === previous.provider);
        if (retirement) orders.done(retirement.name);
        const rotation = state.get('rotation');
        if (previous.id && rotation?.server?.ip !== ip) state.set('rotation', { ...rotation, server: identity(previous) });
        if (matchesSlot) plannedState.set('job', { ...job, phase: 'failed', error: 'оператор подтвердил возврат на прежний VPS' });
        phase('failed', { error: 'оператор подтвердил возврат на прежний VPS' });
        handover.set('pending', null);
        await notify(`↩ Прежний VPS ${ip} проверен и снова обслуживает портал и VPN. Уборка нового VPS оставлена оператору.`);
        return { rollback: true };
      }

      await backups.trustHost(pin.publicKey);
      if (previous?.ours && (previous.provider !== server.provider || previous.id !== server.id)) {
        orders.track(previous.name, {
          until: confirmedAt + config.migration.keepOldHours * HOUR,
          purpose: 'old', provider: previous.provider, id: previous.id, confirmedAt
        });
      }
      state.set('rotation', { lastAt: pending.cutoverAt ?? confirmedAt, server, previous: previous?.id ? identity(previous) : null });
      if (matchesSlot) plannedState.set('job', { ...job, phase: 'done' });
      phase('done', { finishedAt: confirmedAt, error: null });
      handover.set('pending', null);
      await notify(`✅ Новый VPS ${server.name} (${ip}) подтверждён. ${previous?.ours ? `Прежний VPS сохраняется ещё ${config.migration.keepOldHours} ч.` : 'Прежний VPS оставлен оператору.'}`);
      return { rollback: false };
    } finally {
      unlock();
    }
  }

  async function preparedServer(expected) {
    const cloud = clouds[expected.provider];
    const server = (await cloud.servers()).find((candidate) => candidate.id === expected.id);
    if (!server?.ours || server.ip !== expected.ip || server.name !== expected.name) {
      throw new MigrationError('подготовленный VPS не найден у хостера или его адрес изменился');
    }
    const saved = JSON.parse(readFileSync(join(config.dataDir, 'servers', `${server.name}.json`), 'utf8'));
    if (saved.id !== server.id || saved.ip !== server.ip || typeof saved.password !== 'string' || !saved.password) {
      throw new MigrationError('настройки SSH подготовленного VPS не совпадают с данными хостера');
    }
    return { ...server, provider: expected.provider, password: saved.password };
  }

  // хостеры этого переезда: по команде — все (или один выбранный), автоматически — только auto
  let only = null;
  const providerList = () => (only ?? config.providers).filter((name) => clouds[name]);

  // Заказ у хостеров по порядку CLOUD_ORDER: у одного сервер не собрался (или нет денег) —
  // заказ удаляется, и очередь следующего. Zomro, бывает, собирает часами — запасной хостер спасает.
  async function orderServer({ planned = false } = {}) {
    const errors = [];
    const list = providerList();
    let orderStarted = false;
    let preflightDnsFailure = false;
    for (const name of list) {
      const cloud = clouds[name];
      const settings = config[name];
      let ordered = null;
      let submitted = null;
      try {
        const { amount, currency } = await cloud.balance();
        if (amount < 1) throw new MigrationError(`на балансе ${amount} ${currency} — пополните хотя бы до 2 EUR`);
        // имя — уникальное: заказ у прежнего хостера мог остаться в учёте с тем же временем
        let wanted = serverName(now());
        if (orders.list().some((e) => e.name === wanted)) wanted = `${wanted}-${name}`;
        // выбранный тариф сейчас заказать нельзя — следующий по цене в том же дата-центре
        let extra = {};
        if (typeof cloud.tariffs === 'function' && typeof cloud.check === 'function') {
          const pick = await chooseTariff({ provider: name, cloud, settings });
          if (pick.warning) say(`  ⚠ ${NAMES[name]}: ${pick.warning}`);
          if (pick.changed) {
            const t = pick.tariff;
            extra = { [name === 'aeza' ? 'product' : 'pricelist']: t.pricelist, ...(pick.os ? { os: pick.os } : {}) };
            say(`  Выбранный тариф у ${NAMES[name]} сейчас заказать нельзя (${pick.skipped.join('; ')}) — заказываю ${t.name} (${t.price}) в том же дата-центре`);
            await notify(`ℹ️ Тариф у ${NAMES[name]} сейчас заказать нельзя (${pick.skipped[0]}) — для переезда беру ${t.name}, ${t.price}. Выбранный тариф в настройках не меняю.`);
          }
        }
        const tracking = { until: now() + settings.buildTimeout + settings.sshTimeout + 2 * HOUR, purpose: 'migration', provider: name };
        if (planned) {
          // Запись переживёт обрыв сразу после принятия заказа хостером.
          orders.track(wanted, tracking);
          submitted = wanted;
        }
        orderStarted = true;
        ordered = await cloud.order({ name: wanted, ...extra });
        orders.track(ordered.name, tracking);
        if (submitted && submitted !== ordered.name) orders.done(submitted);
        phase('building', { server: ordered.name, provider: name });
        say(`Заказан ${ordered.name} у ${NAMES[name]}, жду сборку до ${Math.round(settings.buildTimeout / MIN)} мин (отменить ожидание — меню, «Переезд сейчас»)`);
        const stop = stopper(cancel, now());
        const built = await cloud.waitFor(ordered.name, {
          timeoutMs: settings.buildTimeout,
          shouldStop: stop,
          progress: ({ minutes, status }) => {
            touch();
            say(`  … собирается ${minutes} мин, состояние: ${status}`);
          }
        });
        const server = { ...built, password: ordered.password, provider: name };
        saveServer(server);
        phase('ssh', { serverId: server.id, ip: server.ip });
        const sshDeadline = now() + settings.sshTimeout;
        while (!(await tcp(server.ip, 22))) {
          if (now() >= sshDeadline) throw new MigrationError(`на новом сервере ${server.ip} не открылся SSH за ${Math.round(settings.sshTimeout / MIN)} мин`);
          stop();
          touch();
          await wait(10000);
        }
        if (hostTrust.verified(server)) await settle(server, Math.max(sshDeadline, now() + 10 * MIN));
        return server;
      } catch (err) {
        preflightDnsFailure ||= !orderStarted && err.code === 'EAI_AGAIN';
        errors.push(`${NAMES[name]}: ${err.message}`);
        say(`✗ ${NAMES[name]}: ${err.message}`);
        if (submitted && !ordered) {
          if (!(err.status >= 400 && err.status < 500 && err.status !== 408)) {
            throw new MigrationError(`итог заказа ${submitted} у ${NAMES[name]} неизвестен: ${err.message}. Запись оставлена для уборки.`);
          }
          orders.done(submitted);
        }
        if (err instanceof CancelledError && ordered) {
          // собирающийся сервер удалить нельзя — в очередь на удаление: служба удалит после сборки
          const r = await orders.abandon({ cloud, provider: name, name: ordered.name });
          say(r.queued ? `  ${ordered.name} (id ${r.id}) — в очереди на удаление` : `  ${ordered.name} ещё не виден у ${NAMES[name]} — уборка удалит его, когда появится`);
          if (err.mode === 'abort' || name === list.at(-1)) throw new MigrationError(`переезд отменён: ожидание сборки у ${NAMES[name]} прервано по вашей просьбе`);
          await notify(`⏭ Ожидание сборки у ${NAMES[name]} отменено — заказываю у следующего хостера: ${NAMES[list[list.indexOf(name) + 1]]}.`);
          continue;
        }
        if (ordered) {
          const target = (await cloud.servers().catch(() => [])).find((x) => x.name === ordered.name);
          if (target) {
            try {
              await cloud.removeWhenReady(target.id, { timeoutMs: 5 * MIN });
              orders.done(ordered.name);
              say(`  заказ ${ordered.name} у ${NAMES[name]} удалён`);
            } catch (e) {
              say(`  заказ ${ordered.name} удалю позже (учёт заказов): ${e.message}`);
            }
          }
        }
        if (name !== list.at(-1)) await notify(`⚠️ ${NAMES[name]} не дала сервер (${err.message}) — заказываю у следующего хостера: ${NAMES[list[list.indexOf(name) + 1]]}.`);
      }
    }
    const message = `ни один хостер не дал сервер — ${errors.join('; ')}`;
    if (!orderStarted && preflightDnsFailure) throw new OrderPreflightDnsError(message);
    throw new MigrationError(message);
  }

  // --- переезд ---
  // providers — хостеры по порядку для этого переезда (по умолчанию — все из CLOUD_ORDER);
  // automatic — переезд без вашей команды (смена по расписанию, авария): только хостеры в режиме auto
  async function migrate({ reason = 'по команде', providers = null, automatic = false, planned = null, allowStaleBackup = false, resumeSsh = null } = {}) {
    const resume = resumeSsh ? handover.get('ssh') : null;
    if (resumeSsh) {
      if (resume?.operationId !== resumeSsh || now() >= resume.expiresAt || !hostTrust.verified(resume.server)) {
        throw new MigrationError('актуальный VPS с подтверждённым ключом SSH не найден');
      }
      ({ reason, providers, automatic, planned, allowStaleBackup } = resume.options);
    }
    if (allowStaleBackup && (automatic || planned)) throw new MigrationError('старый бэкап можно подтвердить только в ручном переезде');
    only = providers ?? (automatic ? config.autoProviders : null);
    if (automatic && !providerList().length) throw new MigrationError(`Для автоматического переезда нет хостера в режиме auto (сейчас: ${config.providers.map((n) => `${NAMES[n]} — ${config.modes[n]}`).join(', ') || 'ни одного'})`);
    if (!config.backupTrust?.publicKey || !config.backupTrust.signingKey) {
      throw new MigrationError('до заказа VPS настройте BACKUP_SIGNING_PUBLIC_KEY и BACKUP_SIGNING_KEY на диспетчере');
    }
    if (!providerList().length) throw new MigrationError('Хостер не настроен: впишите в .env ZOMRO_USER и ZOMRO_PASSWORD или AEZA_API_KEY');
    lock({ newMigration: true, resumeSsh });
    let server = null;
    let frozen = null;
    const freezeAttempts = [];
    let namesMoved = false;
    let pending = null;
    let restoreStarted = false;
    const saveHandover = (extra) => {
      pending = { ...pending, ...extra };
      handover.set('pending', pending);
    };
    let job = null;
    const finishPlanned = planned?.stage === 'finish';
    const savePlan = (extra) => {
      job = { ...job, ...extra };
      plannedState.set('job', job);
    };
    async function waitForSsh(server, oldIp) {
      const expiresAt = Math.min(now() + 2 * HOUR, finishPlanned ? job.expiresAt : planned?.at ?? Infinity);
      if (!Number.isFinite(expiresAt) || now() >= expiresAt) throw new MigrationError('окно подтверждения SSH закончилось');
      hostTrust.request(server, expiresAt);
      orders.track(server.name, { until: expiresAt, purpose: 'migration', provider: server.provider, id: server.id });
      handover.set('ssh', {
        operationId: lease.owner, server: identity(server), oldIp, expiresAt,
        options: { reason, providers, automatic, planned, allowStaleBackup }
      });
      phase('awaiting-ssh', { server: server.name, provider: server.provider, serverId: server.id, ip: server.ip });
      const message = `🔐 ${hostTrust.instruction(server)} Подтверждение ждём до ${msk(expiresAt)}. Переезд продолжится на том же VPS.`;
      say(message);
      await notify(message);
      return { ok: true, awaitingSsh: true };
    }
    try {
      if (planned) {
        const pending = plannedState?.get('job');
        const expected = { prepare: 'preparing', finish: 'finishing' }[planned.stage];
        if (!expected || !config.rotation.enabled || pending?.phase !== expected || pending.at !== planned.at ||
            pending.key !== rotationKey(config, state) ||
            (finishPlanned ? now() < pending.at || !providerList().includes(pending.server?.provider) : now() >= pending.at)) {
          throw new MigrationError('эта плановая смена уже не актуальна');
        }
        job = pending;
      }
      state.set('migration', { phase: 'start', reason, startedAt: started, updatedAt: now(), error: null, ...(job?.server ? { server: job.server.name, provider: job.server.provider, ip: job.server.ip } : {}) });
      const latest = backups.latest();
      if (!latest && !finishPlanned) throw new MigrationError('На диспетчере нет ни одного бэкапа — переезжать не с чего');
      const preparedBackup = finishPlanned ? null : readFileSync(latest.file);
      if (preparedBackup) {
        const { createdAt } = await backups.verify(preparedBackup, { requireSigned: true });
        if (automatic) checkRecoveryBackup({ ...latest, createdAt }, false);
      }
      const oldIp = await resolves();
      if (resume && (oldIp !== resume.oldIp || !providerList().includes(resume.server.provider))) {
        throw new MigrationError('исходный сервер или список хостеров изменился за время подтверждения SSH');
      }
      let oldServer = null;
      for (const name of providerList()) {
        if (oldServer || !oldIp) break;
        const found = (await clouds[name].servers().catch(() => [])).find((x) => x.ip === oldIp);
        if (found) oldServer = { ...found, provider: name };
      }
      const probe = await monitor.probeServer();
      if (planned && (!oldIp || !probe.ok || probe.ip !== oldIp || (finishPlanned && job.oldIp !== oldIp))) {
        throw new MigrationError('исходный сервер недоступен или его адрес изменился — плановая смена остановлена');
      }
      say(`Переезд ${reason}. Сейчас: ${config.portalHost} → ${oldIp ?? '?'}${oldServer ? ` (${oldServer.name || oldServer.id}, ${NAMES[oldServer.provider]})` : ''}, из РФ ${probe.ok ? 'доступен' : `недоступен: ${probe.reason}`}. Хостеры по очереди: ${providerList().map((n) => NAMES[n]).join(' → ')}`);
      if (finishPlanned) {
        server = await preparedServer(job.server);
        if (server.ip === oldIp) throw new MigrationError('подготовленный VPS уже отвечает за имя портала');
        if (!hostTrust.verified(server)) return await waitForSsh(server, oldIp);
        await root(server, 'test -s /home/deploy/family-vpn/.prepared', 'проверка подготовленного VPS', { timeoutMs: MIN });
        await notify(`🚚 Плановая смена на ${msk(job.at)}: переключаю портал на подготовленный VPS ${server.name}.`);
      } else {
        if (resume) {
          server = await preparedServer(resume.server);
          phase('ssh', { server: server.name, provider: server.provider, serverId: server.id, ip: server.ip });
          await settle(server, now() + Math.max(config[server.provider].sshTimeout, 10 * MIN));
        } else {
          await notify(`🚚 Переезд ${reason}: заказываю новый сервер (${providerList().map((n) => NAMES[n]).join(', затем ')}). Сообщу, когда он будет готов.`);
          server = await orderServer({ planned: Boolean(planned) });
        }
        if (!hostTrust.verified(server)) return await waitForSsh(server, oldIp);
        say(`✓ Сервер готов: ${server.name} у ${NAMES[server.provider]}, IP ${server.ip} (через ${elapsed()})`);
        phase('prepare');
        await bootstrap(server);
        say('Подготовка нового сервера (restore.sh --prepare)…');
        await restore(server, '--prepare', await reseal({ 'backup.tar.gz.age': preparedBackup }));
        say('✓ Новый сервер подготовлен: AmneziaWG с прежними ключами');
        if (planned) {
          const expiresAt = Math.max(now(), job.at) + 2 * HOUR;
          orders.track(server.name, { until: expiresAt, purpose: 'migration', provider: server.provider, id: server.id });
          phase('prepared');
          savePlan({ phase: 'prepared', server: identity(server), oldIp, expiresAt });
          if (resume) handover.set('ssh', null);
          await notify(`✓ VPS ${server.name} подготовлен к плановой смене на ${msk(job.at)}. До переключения портал остаётся на старом VPS.`);
          return { ok: true, prepared: true };
        }
      }
      if (resume) handover.set('ssh', null);

      // 3. заморозка старого — напрямую, иначе через новый сервер
      if (finishPlanned && (await resolves()) !== oldIp) throw new MigrationError('адрес исходного портала изменился перед заморозкой');
      saveHandover({
        operationId: lease.owner,
        server: identity(server),
        previous: oldServer ? { ...identity(oldServer), ours: oldServer.ours } : { ip: oldIp },
        slot: job?.at ?? null,
        freezeState: 'requested',
        dnsState: 'before-request'
      });
      phase('freeze');
      if (finishPlanned) savePlan({ freezeStarted: true });
      let final = null;
      let unreachableFromBoth = true;
      for (const [how, options] of [['напрямую', {}], ['через новый сервер', { proxy: viaNew(server) }]]) {
        freezeAttempts.push(options);
        try {
          final = await backups.freeze(options);
          frozen = options;
          say(`✓ Старый сервер заморожен (${how}): финальный бэкап и сертификаты получены`);
          break;
        } catch (err) {
          unreachableFromBoth &&= err.beforeCommand === true;
          say(`  заморозить ${how} не вышло: ${err.message}`);
        }
      }
      let sealed;
      if (final) {
        saveHandover({ freezeState: 'archive-ready' });
        sealed = await reseal({ 'backup.tar.gz.age': readFileSync(final.backup), 'caddy.tar.gz.age': readFileSync(final.caddy) });
      } else {
        if (finishPlanned || probe.ok) throw new MigrationError('старый сервер доступен из РФ, но не замораживается — переезд остановлен, чтобы не было двух ботов. Обновите портал на старом сервере');
        if (!unreachableFromBoth) throw new MigrationError('итог заморозки неизвестен. Перед восстановлением проверьте старый портал');
        saveHandover({ freezeState: 'unreachable' });
        const recovery = backups.latest() ?? latest;
        const archive = readFileSync(recovery.file);
        const { createdAt } = await backups.verify(archive, { requireSigned: true });
        const snapshot = checkRecoveryBackup({ ...recovery, createdAt }, allowStaleBackup);
        say(`⚠️ Старый сервер не отвечает — переезжаю с последнего бэкапа: ${snapshot}`);
        await notify(`⚠️ Старый сервер не отвечает ни из РФ, ни из-за рубежа — переезжаю с последнего бэкапа: ${snapshot}. После переноса сверьте платежи, участников и VPN-ключи за пропущенный период.`);
        sealed = await reseal({ 'backup.tar.gz.age': archive });
      }

      // 4. портал, имена, Caddy — на новом
      phase('finish');
      say('Перенос портала и имён (restore.sh --finish)…');
      let restored;
      try {
        restored = await restore(server, '--finish', sealed, () => {
          saveHandover({ dnsState: 'unknown' });
          restoreStarted = true;
        });
      } catch (err) {
        if (restoreStarted && err.commandNotStarted) {
          restoreStarted = false;
          saveHandover({ dnsState: 'before-request' });
        }
        if (restoreStarted) {
          const stopped = Number.isInteger(err.exitCode) && err.exitCode !== 255;
          const legacyBeforeRequest = !err.dnsPhase && err.exitCode === 1 && /Остановка на шаге «[1-6]\/7\b/.test(err.message);
          const beforeRequest = stopped && (err.dnsPhase === 'before-request' || legacyBeforeRequest);
          const vpnHost = err.dnsNames?.[1] === config.portalHost ? err.dnsNames[2] : null;
          namesMoved = !beforeRequest || !oldIp || (await resolves()) !== oldIp || (vpnHost !== null && (await resolves(vpnHost)) !== oldIp);
          saveHandover({ dnsState: stopped ? err.dnsPhase ?? (legacyBeforeRequest ? 'before-request' : 'unknown') : 'unknown', ...(vpnHost ? { vpnHost } : {}) });
        }
        throw err;
      }
      namesMoved = true;
      // новый сервер — рабочий: из учёта брошенных заказов его вычеркнуть
      orders.done(server.name);

      // 5. проверка из РФ
      phase('verify');
      const names = dnsNames(restored);
      if (names?.[1] !== config.portalHost) throw new MigrationError('не удалось подтвердить имена портала и VPN после восстановления');
      const vpnHost = names[2];
      saveHandover({ vpnHost, dnsState: 'accepted', cutoverAt: now() });
      // Ключ диспетчера у root больше не нужен после завершения восстановления.
      await rootSshRetry(server, `sed -i '/${MARK}/d' /root/.ssh/authorized_keys`, { timeoutMs: MIN });
      const verifyDeadline = now() + 15 * MIN;
      while (!(await checkNamesAndPortal(vpnHost, server.ip))) {
        if (now() >= verifyDeadline) throw new MigrationError('портал и имя VPN не подтвердили переход на новый VPS из РФ');
        await wait(30000);
      }
      saveHandover({ dnsState: 'verified', backupIp: server.ip });
      await verifyBackup(vpnHost, server.ip, pinnedHost(server));
      phase('awaiting-vpn');
      if (finishPlanned) savePlan({ phase: 'awaiting-vpn' });
      const confirmation = `Портал и бэкап проверены. Подключитесь к VPN контрольным ключом и подтвердите: node src/cli.js migrate-confirm ${server.ip} --vpn-ok. Прежний VPS сохранён.`;
      say(confirmation);
      await notify(confirmation);
      return { ok: true, server, reachable: true, awaitingConfirmation: true };
    } catch (err) {
      if (!withStateLock(config.dataDir, ownsLock)) throw err;
      if (handover.get('ssh')?.operationId === lease.owner) throw err;
      if (resume) handover.set('ssh', null);
      if (planned && !job) throw err;
      const message = err.message;
      say(`✗ ${message}`);
      state.set('migration', { ...(state.get('migration') ?? {}), phase: 'failed', error: message, updatedAt: now() });
      if (planned?.stage === 'prepare' && err instanceof OrderPreflightDnsError) {
        const retries = job.retries ?? 0;
        const delay = PLANNED_DNS_RETRY_DELAYS[retries];
        const retryAt = delay === undefined ? null : now() + delay;
        if (retryAt !== null && retryAt < job.at) {
          savePlan({ phase: 'retry', error: message, retries: retries + 1, retryAt });
          await notify(`⚠️ Плановая смена на ${msk(job.at)}: сбой DNS до заказа VPS. Повторю подготовку после ${msk(retryAt)}. Старый сервер не трогали.`);
          return { ok: false, retryAt };
        }
      }
      if (namesMoved) {
        if (server) orders.done(server.name);
        if (finishPlanned) savePlan({ phase: 'needs-check', error: message });
        await notify(`⚠️ Переезд требует проверки DNS и работы портала: ${message}. Оба VPS сохранены.`);
        throw err;
      }
      if (restoreStarted) {
        try {
          await root(server, 'if [ -f /home/deploy/family-vpn/docker-compose.yml ]; then cd /home/deploy/family-vpn && docker compose --ansi never stop portal caddy; fi', 'остановка нового портала перед откатом', { timeoutMs: MIN });
        } catch (stopError) {
          if (finishPlanned) savePlan({ phase: 'needs-check', error: stopError.message });
          await notify(`⚠️ Перед откатом не удалось остановить новый портал: ${stopError.message}. Оба VPS сохранены.`);
          throw err;
        }
      }
      // откат: старый — разморозить, новый — удалить
      let restoredOld = false;
      let unfreezeError = null;
      for (const route of frozen ? [frozen] : freezeAttempts) {
        try {
          await backups.unfreeze(route);
          const oldIp = pending?.previous?.ip;
          const resumed = oldIp ? await monitor.probeServer(oldIp) : null;
          if (!resumed?.ok || resumed.ip !== oldIp) throw new Error('прежний портал не прошёл проверку HTTPS после разморозки');
          say('↩ Старый сервер разморожен');
          restoredOld = true;
          state.update('migration', (current) => ({ ...current, rollbackConfirmedAt: now() }));
          break;
        } catch (e) {
          unfreezeError = e;
          say(`✗ Старый сервер не разморозился: ${e.message}`);
        }
      }
      if (unfreezeError && !restoredOld) {
        if (finishPlanned) {
          savePlan({ phase: 'needs-check', error: `не подтверждена разморозка: ${unfreezeError.message}` });
          await notify(`⚠️ Плановая смена остановлена. Проверьте старый портал и выполните unfreeze при необходимости. Оба VPS сохранены.`);
          throw err;
        }
        await notify(`⚠️ Переезд не удался, и разморозка не подтверждена: ${unfreezeError.message}. Оба VPS сохранены. Проверьте старый портал и выполните unfreeze при необходимости.`);
        throw err;
      }
      // неудачные заказы orderServer убрал сам; здесь — готовый новый сервер
      const target = server;
      if (target) {
        try {
          await clouds[target.provider].removeWhenReady(target.id, { timeoutMs: 5 * MIN });
          if (target.name) orders.done(target.name);
          say(`↩ Новый сервер ${target.name} удалён`);
        } catch (e) {
          say(`  новый сервер удалю позже (учёт заказов): ${e.message}`);
        }
      }
      handover.set('pending', null);
      if (planned) savePlan({ phase: 'failed', error: message });
      await notify(`⚠️ Переезд ${reason} не удался: ${message}. ${restoredOld ? 'Старый сервер снова работает.' : unfreezeError ? 'Старый сервер требует проверки.' : 'Старый сервер не трогали.'}`);
      throw err;
    } finally {
      unlock();
    }
  }

  return { migrate, confirm };
}

export { createMigration, MigrationError };
