import { mkdirSync, readFileSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { tcpOpen } from './zomroTest.js';
import { serverName, ZomroBuildError } from './cloud.js';
import { stopper, CancelledError } from './cancel.js';
import { chooseTariff, MAX_MIGRATION_ORDERS, ZOMRO_BUILD_LIMIT_MS } from './tariffPick.js';
import { createTariffStats } from './tariffStats.js';
import { firstDeadline } from './billing.js';
import { earlyFinishDue, rotationKey } from './plannedRotation.js';
import { createMigrationLog } from './migrationLog.js';
import { msk } from './schedule.js';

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

class MigrationError extends Error {}

const NAMES = { zomro: 'Zomro', aeza: 'Aeza' };

// Вывод SSH приходит двумя блоками (stdout, затем stderr). Сообщения Docker в конце
// не должны вытеснять попытки переключения DuckDNS из журнала переезда.
const logTail = (lines, count) => lines.filter((line, i) =>
  i >= lines.length - count || /^(?:[⚠✓] )?DuckDNS .*попытка \d+\/\d+/.test(line));

function createMigration({ config, keys, state, plannedState, clouds = {}, backups, monitor, orders, notify: send, run, lookup, now = () => Date.now(), wait = sleep, tcp = tcpOpen, out = console.log, cancel = null, journal = createMigrationLog(config, now) }) {
  const dir = join(config.dataDir, 'migration');
  const lockFile = join(config.dataDir, 'migration.lock');
  const knownRoot = join(dir, 'known_hosts_root');
  const started = now();
  const elapsed = () => `${Math.max(1, Math.round((now() - started) / MIN))} мин`;
  const display = (line) => out(`[${new Date(now()).toISOString().slice(11, 16)} UTC] ${journal.redact(line)}`);
  const say = (line) => {
    journal.write(line);
    display(line);
  };
  const notify = (text) => {
    journal.write(text);
    return send(journal.redact(text));
  };
  const stats = createTariffStats(config.dataDir, now);
  // Сбой записи статистики после покупки не должен приводить к удалению
  // готового VPS, ещё одному заказу или откату завершённого переезда.
  function saveStats(action) {
    try {
      return action();
    } catch (err) {
      say(`⚠️ Не удалось сохранить статистику тарифов Zomro (${err.code ?? 'ошибка данных'}). Проверьте zomro-tariffs.json.`);
    }
  }

  // --- одновременно — только один переезд ---
  function lock() {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      writeFileSync(lockFile, `${JSON.stringify({ pid: process.pid, at: now() })}\n`, { flag: 'wx', mode: 0o600 });
      return;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    // замок старше 8 часов — переезд упал, не убрав его (контейнер перезапустился)
    const age = now() - statSync(lockFile).mtimeMs;
    if (age < 8 * HOUR) throw new MigrationError(`Переезд уже идёт (начат ${Math.round(age / MIN)} мин назад) — посмотрите migrate-status`);
    writeFileSync(lockFile, `${JSON.stringify({ pid: process.pid, at: now() })}\n`, { mode: 0o600 });
  }
  const touch = () => writeFileSync(lockFile, `${JSON.stringify({ pid: process.pid, at: now() })}\n`, { mode: 0o600 });
  const unlock = () => rmSync(lockFile, { force: true });

  // ход переезда — для migrate-status и меню
  function phase(name, extra = {}) {
    journal.write(`Этап ${name}${extra.serverId ? `, VPS ${extra.serverId}` : ''}${extra.ip ? `, IP ${extra.ip}` : ''}`);
    const current = state.get('migration') ?? {};
    state.set('migration', { ...current, ...extra, phase: name, updatedAt: now() });
    touch();
  }

  // --- новый сервер: root по паролю, заданному при заказе ---
  // Хостер может перевыдать тот же IP другому VPS. Ключ закрепляем за
  // экземпляром, а не за адресом. Ранее подготовленные VPS проверяем по IP.
  function hostOptions(server) {
    const options = [`StrictHostKeyChecking=${server.sshPinned ? 'yes' : 'accept-new'}`, `UserKnownHostsFile=${knownRoot}`];
    if (server.sshById) {
      if (!/^(zomro|aeza)$/.test(server.provider) || !server.id || !/^[a-z0-9_-]+$/i.test(server.id)) {
        throw new MigrationError('Неверный идентификатор VPS для проверки SSH');
      }
      options.push(`HostKeyAlias=nomad-${server.provider}-${server.id}`);
    }
    return options.flatMap(option => ['-o', option]);
  }

  function rootSsh(server, script, { input = null, timeoutMs = 10 * MIN, what = 'удаление временного ключа диспетчера' } = {}) {
    return journal.ssh(what, server, (onLine) => run('sshpass', [
      '-e', 'ssh', '-F', '/dev/null',
      ...hostOptions(server),
      '-o', 'PubkeyAuthentication=no',
      '-o', 'ConnectTimeout=20',
      '-o', 'ServerAliveInterval=15',
      `root@${server.ip}`, script
    ], { env: { ...process.env, SSHPASS: server.password }, input, timeoutMs, onLine }));
  }

  // ssh упал, не дойдя до команды: сервер не принял соединение. У нового сервера так бывает в первые
  // минуты — первая загрузка образа кончается перезагрузкой или перезапуском sshd (cloud-init ставит
  // обновления). Команда при этом не выполнялась — повторить её можно, не боясь сделать дважды.
  const UNREACHABLE = /connect to host \S+ port \d+: (Connection refused|Connection timed out|No route to host|Network is unreachable)|kex_exchange_identification|ssh_exchange_identification|Connection (reset|closed) by \S+ port \d+|Connection timed out during banner exchange/i;
  const unreachable = (res) => res.code === 255 && UNREACHABLE.test(String(res.stderr ?? ''));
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
  async function rootSshRetry(server, script, options) {
    const deadline = now() + reconnectMs(server);
    for (;;) {
      const res = await rootSsh(server, script, options);
      if (!unreachable(res) || now() >= deadline) return res;
      say(`  SSH ${server.ip} не принял соединение (${why(res)}) — жду, пока сервер поднимется, и повторяю`);
      touch();
      await waitPort(server, deadline);
    }
  }

  // Порт 22 открылся — это ещё не готовность: сервер может тут же перезагрузиться или перезапустить
  // sshd. Готов — когда пускает root по паролю и cloud-init (если есть) закончил первую настройку.
  async function settle(server, deadline) {
    const check = 'if command -v cloud-init >/dev/null 2>&1; then timeout 900 cloud-init status --wait >/dev/null 2>&1 || true; fi; uptime';
    for (;;) {
      const res = await rootSsh(server, check, { timeoutMs: 16 * MIN, what: 'проверка готовности SSH' });
      if (res.code === 0) {
        server.sshPinned = true;
        return;
      }
      if (res.code === 7 || /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(String(res.stderr))) {
        journal.failed();
        throw new MigrationError(`VPS ${server.id} (${server.ip}): проверка ключа SSH не пройдена. Ключ автоматически не заменяю`);
      }
      if (now() >= deadline) {
        journal.failed();
        throw new MigrationError(`на новом сервере ${server.ip} SSH так и не заработал (${res.timedOut ? 'не уложилось во время' : why(res)})`);
      }
      say(`  SSH ${server.ip} ещё не готов (${res.timedOut ? 'не уложилось во время' : why(res)}) — жду`);
      touch();
      await waitPort(server, deadline);
    }
  }

  async function root(server, script, what, options) {
    const res = await rootSshRetry(server, script, { ...options, what });
    if (res.code !== 0) {
      journal.failed();
      const lines = journal.redact(`${res.stdout}\n${res.stderr}`).split('\n').map((l) => l.trimEnd()).filter(Boolean);
      // В сообщение — последние строки без отступа в 4 пробела: так restore.sh печатает состояние
      // контейнеров и их журналы, а сама ошибка docker и «✗ Остановка…» — без отступа.
      const file = join(dir, 'last-failure.log');
      const tail = logTail(lines.filter((l) => !/^ {4}/.test(l)), 6).join('\n');
      const more = lines.some((l) => /^ {4}/.test(l)) ? `\nСостояние контейнеров и журналы — в ${file} на диспетчере` : '';
      throw new MigrationError(`${what}: ${res.timedOut ? 'не уложилось во время' : `код ${res.code}`}${tail ? `\n${tail}` : ''}${more}`);
    }
    return res.stdout.toString();
  }

  // До старого сервера через новый: ключ диспетчера, который на время переезда лежит у root
  // нового сервера. Сама команда на старом — та же, что напрямую (dispatcher-command.sh).
  const viaNew = (server) =>
    `ssh -F /dev/null -i ${keys.sshFile} -o BatchMode=yes -o IdentitiesOnly=yes ${hostOptions(server).join(' ')} -o ConnectTimeout=20 -W %h:%p root@${server.ip}`;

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
    const caddy = sealed.files['caddy.tar.gz.age'] ? `--caddy ${WORK}/caddy.tar.gz.age ` : '';
    beforeRun();
    const output = await root(server, `NO_COLOR=1 bash /root/sub-website/server/scripts/restore.sh ${mode} --key-file ${WORK}/key ${caddy}${WORK}/backup.tar.gz.age; code=$?; rm -rf ${WORK}; exit $code`, `restore.sh ${mode}`, { timeoutMs: 45 * MIN });
    // Полный вывод уже в журнале SSH. В консоль — короткая сводка.
    for (const line of logTail(journal.redact(output).split('\n').filter((l) => /✓|⚠|✗|▶/.test(l)), 12)) display(`  ${line.trim()}`);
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
    writeFileSync(join(servers, `${server.name}.json`), `${JSON.stringify({ id: server.id, name: server.name, ip: server.ip, password: server.password, sshById: server.sshById, createdAt: now() })}\n`, { mode: 0o600 });
  }

  async function resolves(host = config.portalHost) {
    try {
      return (await lookup(host)).address;
    } catch (err) {
      journal.write(`DNS ${host} — ${err.code ?? err.message}`);
      return null;
    }
  }

  const identity = ({ id, name, ip, provider, orderedAt, paidUntil }) => ({ id, name, ip, provider, orderedAt, paidUntil });

  async function removeUnused(cloud, provider, target) {
    const active = state.get('rotation')?.server;
    const guard = async fresh => {
      if (active?.provider === provider && active.id === fresh.id) return false;
      if (!fresh.ip) return true;
      const portal = await resolves();
      return portal && portal !== fresh.ip && active?.ip !== fresh.ip && state.get('migration')?.oldIp !== fresh.ip;
    };
    if (!await guard(target)) throw new MigrationError('Защита рабочего VPS от удаления');
    await cloud.removeWhenReady(target.id, { timeoutMs: 5 * MIN, expectedName: target.name, guard });
    if (cloud.server && await cloud.server(target.id).catch(() => true)) {
      orders.enqueue({ provider, id: target.id, name: target.name, paidUntil: target.paidUntil, deleteRequestedAt: now() });
      orders.done(target.name);
      say(`  Удаление ${target.name} отправлено, служба проверит результат`);
      return;
    }
    orders.done(target.name);
    say(`↩ Новый сервер ${target.name} у ${NAMES[provider]} удалён`);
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
    return { ...server, provider: expected.provider, password: saved.password, sshById: saved.sshById === true, sshPinned: true, orderedAt: expected.orderedAt,
      paidUntil: server.paidUntil ?? expected.paidUntil };
  }

  // хостеры этого переезда: по команде — все (или один выбранный), автоматически — только auto
  let only = null;
  const providerList = () => (only ?? config.providers).filter((name) => clouds[name]);

  // Общий счётчик на весь переезд, включая запасного хостера. После подтверждённого
  // отказа или зависания Zomro сначала пробуем другой тариф в том же дата-центре.
  async function orderServer({ planned = false } = {}) {
    const errors = [];
    const list = providerList();
    const pending = orders.list().find((e) => e.purpose === 'pending' && list.includes(e.provider) && e.until > now());
    if (pending) throw new MigrationError(`итог заказа ${pending.name} у ${NAMES[pending.provider]} неизвестен. Проверьте кабинет хостера. Повторный заказ остановлен.`);
    const attempts = list.map(name => ({ name }));
    const usedNames = new Set();
    // Учитываем и отмену, отправленную во время подбора второго тарифа.
    const stop = stopper(cancel, now());
    let count = 0;
    while (attempts.length && count < MAX_MIGRATION_ORDERS) {
      const { name, stalled } = attempts.shift();
      const cloud = clouds[name];
      const settings = config[name];
      const buildLimitMs = name === 'zomro' ? ZOMRO_BUILD_LIMIT_MS : undefined;
      const timeoutMs = Math.max(settings.buildTimeout, buildLimitMs ?? 0);
      let ordered = null;
      let submitted = null;
      let confirmedId = null;
      let purchasedAt;
      try {
        stop();
        const { amount, currency } = await cloud.balance();
        if (amount < 1) throw new MigrationError(`на балансе ${amount} ${currency} — пополните хотя бы до 2 EUR`);
        // При ранней ошибке обе покупки возможны в одну минуту. Первый VPS
        // к этому моменту уже мог исчезнуть из очереди.
        const base = serverName(now());
        const taken = new Set(orders.list().map(e => e.name));
        let wanted = base;
        for (let suffix = 1; usedNames.has(wanted) || taken.has(wanted); suffix++) {
          wanted = `${base}-${name}${suffix === 1 ? '' : '-' + suffix}`;
        }
        // выбранный тариф сейчас заказать нельзя — следующий по цене в том же дата-центре
        let extra = {};
        let price;
        const { blocked, preferred } = name === 'zomro' ? stats.snapshot(settings) : {};
        for (const [id, until] of blocked ?? []) {
          journal.write(`Zomro — тариф ${id} в ДЦ ${settings.datacenter} исключён до ${msk(until)}`);
        }
        if (typeof cloud.tariffs === 'function' && typeof cloud.check === 'function') {
          const pick = await chooseTariff({ provider: name, cloud, settings, stalled, blocked, preferred });
          price = pick.tariff?.termPrice;
          if (pick.warning) say(`  ⚠ ${NAMES[name]}: ${pick.warning}`);
          if (name === 'zomro' && pick.os) extra.os = pick.os;
          if (name === 'zomro' && Number.isFinite(pick.tariff?.perDay)) journal.write(`Zomro — цена в каталоге: ${pick.tariff.perDay} EUR за день`);
          if (pick.changed) {
            const t = pick.tariff;
            extra = { [name === 'aeza' ? 'product' : 'pricelist']: t.pricelist, ...(pick.os ? { os: pick.os } : {}) };
            if (stalled) {
              const change = `Zomro: меняю тариф ${stalled} на ${t.pricelist} (${t.name}, ${t.price}) в том же дата-центре. Заказ ${count + 1} из ${MAX_MIGRATION_ORDERS}.`;
              say(change);
              await notify(`⚠️ ${change} Настройки остаются прежними.`);
            } else if (pick.remembered) {
              const message = `Zomro: беру тариф последнего успешного переезда ${t.pricelist} (${t.name}, ${t.price}). В настройках остаётся ${settings.pricelist}.`;
              say(message);
              await notify(`ℹ️ ${message}`);
            } else {
              const reason = pick.skipped.join('; ') || 'нет в каталоге';
              say(`  Выбранный тариф у ${NAMES[name]} сейчас заказать нельзя (${reason}) — заказываю ${t.name} (${t.price}) в том же дата-центре`);
              await notify(`ℹ️ Тариф у ${NAMES[name]} сейчас заказать нельзя (${pick.skipped[0] ?? 'нет в каталоге'}) — для переезда беру ${t.name}, ${t.price}. Выбранный тариф в настройках не меняю.`);
            }
          }
        }
        if (stalled && (!extra.pricelist || extra.pricelist === stalled)) throw new MigrationError('Другой тариф Zomro не найден');
        if (blocked?.has(extra.pricelist ?? settings.pricelist)) throw new MigrationError('Тариф Zomro временно исключён после ошибки сборки');
        stop();
        const tracking = { until: now() + timeoutMs + settings.sshTimeout + 2 * HOUR, purpose: 'migration', provider: name, price, purchasedAt: now() };
        if (planned && name !== 'zomro') {
          // Запись переживёт обрыв сразу после принятия заказа хостером.
          orders.track(wanted, tracking);
          submitted = wanted;
        }
        const tariff = extra.product ?? extra.pricelist ?? settings.product ?? settings.pricelist;
        // Считаем вызов заказа заранее: даже при обрыве нельзя превысить лимит.
        count++;
        usedNames.add(wanted);
        journal.write(`Заказ ${count}/${MAX_MIGRATION_ORDERS} ${wanted} — ${NAMES[name]}, тариф ${tariff}, дата-центр ${settings.datacenter ?? 'по тарифу'}`);
        ordered = await cloud.order({ name: wanted, ...extra }, (orderName, terms) => {
          stop();
          tracking.purchasedAt = now();
          purchasedAt = tracking.purchasedAt;
          tracking.price = terms?.price ?? tracking.price;
          orders.reserve(orderName, { ...tracking, ...terms });
          submitted = orderName;
        });
        journal.hide(ordered.password);
        if (!submitted || name !== 'zomro') orders.track(ordered.name, tracking);
        if (submitted && submitted !== ordered.name) orders.done(submitted);
        phase('building', { server: ordered.name, provider: name, orderNumber: count, tariff, serverId: null, ip: null });
        if (ordered.warning) say(`  ⚠ ${NAMES[name]}: ${ordered.warning}. Проверяю список VPS без повторного заказа.`);
        say(`Заказ ${count}/${MAX_MIGRATION_ORDERS}: ${ordered.name} у ${NAMES[name]}, тариф ${tariff}, жду сборку до ${(buildLimitMs ?? settings.buildTimeout) / MIN} мин (отменить ожидание — меню, «Переезд сейчас»)`);
        const buildStarted = now();
        const built = await cloud.waitFor(ordered.name, {
          timeoutMs,
          buildLimitMs,
          checkBuildErrors: name === 'zomro',
          shouldStop: stop,
          expected: ordered.expected,
          onFound: (s) => {
            orders.found({ ...s, provider: name, name: ordered.name }, tracking);
            confirmedId = s.id;
            say(`  ${NAMES[name]}: ${ordered.name} появился в списке, id ${s.id}, состояние: ${s.status ?? '?'}`);
          },
          progress: ({ minutes, status }) => {
            touch();
            say(`  … собирается ${minutes} мин, состояние: ${status}`);
          }
        });
        const server = { ...built, password: ordered.password, provider: name, orderedAt: tracking.purchasedAt, sshById: true, sshPinned: false };
        if (!confirmedId) orders.found(server, tracking);
        if (name === 'zomro') {
          const end = firstDeadline(server, server.orderedAt);
          journal.write(`Zomro VPS ${server.id} — ${server.paidUntil ? 'оплачен до ' + msk(server.paidUntil) : 'срок оплаты не получен'}; предел для планирования ${msk(end)}`);
          const duration = Math.max(0, now() - buildStarted);
          server.zomroTariff = { datacenter: settings.datacenter, pricelist: tariff, configured: settings.pricelist };
          saveStats(() => stats.built(server.zomroTariff, duration));
          journal.write(`Zomro — тариф ${tariff}, VPS ${server.id} получил IPv4 за ${Math.round(duration / 1000)} с`);
        }
        saveServer(server);
        phase('ssh', { serverId: server.id, ip: server.ip });
        const sshDeadline = now() + settings.sshTimeout;
        while (!(await tcp(server.ip, 22))) {
          journal.write(`SSH ${server.ip} — порт 22 ещё не открыт`);
          if (now() >= sshDeadline) throw new MigrationError(`на новом сервере ${server.ip} не открылся SSH за ${Math.round(settings.sshTimeout / MIN)} мин`);
          stop();
          touch();
          await wait(10000);
        }
        await settle(server, Math.max(sshDeadline, now() + 10 * MIN));
        return server;
      } catch (err) {
        if (err.status || err.code) journal.write(`${NAMES[name]} — ${err.status ? `HTTP ${err.status}` : err.code}`);
        errors.push(`${NAMES[name]}: ${err.message}`);
        say(`✗ ${NAMES[name]}: ${err.message}`);
        if (submitted && !ordered) {
          if (!err.rejected && !(err.status >= 400 && err.status < 500 && err.status !== 408)) {
            throw new MigrationError(`итог заказа ${submitted} у ${NAMES[name]} неизвестен: ${err.message}. Запись оставлена для уборки.`);
          }
          orders.done(submitted);
        }
        const next = count < MAX_MIGRATION_ORDERS ? attempts[0]?.name : null;
        if (err instanceof CancelledError) {
          if (!ordered) {
            if (err.mode === 'abort' || !next) throw new MigrationError('переезд отменён до заказа следующего VPS');
            continue;
          }
          // собирающийся сервер удалить нельзя — в очередь на удаление: служба удалит после сборки
          const r = await orders.abandon({ cloud, provider: name, name: ordered.name });
          say(r.queued ? `  ${ordered.name} (id ${r.id}) — в очереди на удаление` : `  ${ordered.name} ещё не виден у ${NAMES[name]} — уборка удалит его, когда появится`);
          if (err.mode === 'abort' || !next) throw new MigrationError(`переезд отменён: ожидание сборки у ${NAMES[name]} прервано по вашей просьбе`);
          await notify(`⏭ Ожидание сборки у ${NAMES[name]} отменено — заказываю у следующего хостера: ${NAMES[next]}.`);
          continue;
        }
        if (ordered && (err.unconfirmed || (name === 'zomro' && submitted && !confirmedId))) {
          throw new MigrationError(`итог заказа ${ordered.name} у ${NAMES[name]} неизвестен: ${err.message}. Проверьте кабинет хостера. Запись оставлена для уборки.`);
        }
        if (name === 'zomro' && err instanceof ZomroBuildError) {
          const vps = err.server;
          if (!vps.ours || vps.id !== confirmedId || vps.name !== ordered?.name || !vps.pricelist) {
            throw new MigrationError('Не удалось подтвердить VPS для смены тарифа. Проверьте кабинет Zomro.');
          }
          // Zomro обычно запрещает удаление во время сборки. Сначала сохраняем
          // очередь по id, затем освобождаем запись заказа и только потом платим.
          orders.enqueue({ provider: name, id: vps.id, name: vps.name, paidUntil: firstDeadline(vps, purchasedAt) });
          orders.done(vps.name);
          say(`  ${vps.name} (id ${vps.id}, тариф ${vps.pricelist}) — в очереди на удаление`);
          const failed = saveStats(() => stats.failed(vps));
          const note = failed ? `Тариф ${vps.pricelist} в ДЦ ${vps.datacenter} исключён на 24 ч до ${msk(failed.blockedUntil)}.`
            : `Не удалось сохранить блокировку тарифа ${vps.pricelist}.`;
          await notify(`⚠️ Zomro: ${err.message}. ${note} VPS в очереди на удаление. До удаления возможны списания.`);
          if (count < MAX_MIGRATION_ORDERS) attempts.unshift({ name, stalled: vps.pricelist });
          continue;
        }
        if (ordered) {
          const target = (await cloud.servers().catch(() => [])).find((x) => x.name === ordered.name && (!confirmedId || x.id === confirmedId));
          if (target) {
            try {
              await removeUnused(cloud, name, target);
            } catch (e) {
              say(`  заказ ${ordered.name} удалю позже (учёт заказов): ${e.message}`);
            }
          }
        }
        if (next) await notify(`⚠️ ${NAMES[name]} не дала сервер (${err.message}) — заказываю у следующего хостера: ${NAMES[next]}.`);
      }
    }
    const limit = count >= MAX_MIGRATION_ORDERS ? `. Достигнут лимит заказов за переезд (${count}/${MAX_MIGRATION_ORDERS})` : '';
    throw new MigrationError(`ни один хостер не дал сервер — ${errors.join('; ')}${limit}`);
  }

  // --- переезд ---
  // providers — хостеры по порядку для этого переезда (по умолчанию — все из CLOUD_ORDER);
  // automatic — переезд без вашей команды (смена по расписанию, авария): только хостеры в режиме auto
  async function migrate({ reason = 'по команде', providers = null, automatic = false, planned = null } = {}) {
    only = providers ?? (automatic ? config.autoProviders : null);
    if (automatic && !providerList().length) throw new MigrationError(`Для автоматического переезда нет хостера в режиме auto (сейчас: ${config.providers.map((n) => `${NAMES[n]} — ${config.modes[n]}`).join(', ') || 'ни одного'})`);
    if (!providerList().length) throw new MigrationError('Хостер не настроен: впишите в .env ZOMRO_USER и ZOMRO_PASSWORD или AEZA_API_KEY');
    lock();
    let server = null;
    let frozen = null;
    const freezeAttempts = [];
    let namesMoved = false;
    let job = null;
    const finishPlanned = planned?.stage === 'finish';
    const savePlan = (extra) => {
      job = { ...job, ...extra };
      plannedState.set('job', job);
    };
    const deferFinish = (why) => {
      say(`Переключение отложено: ${why}. Подготовленный VPS сохранён.`);
      phase('prepared');
      savePlan({ phase: 'prepared', outageSince: null });
      return { ok: true, prepared: true };
    };
    const requireOriginalIp = (ip) => {
      if (ip === job.oldIp) return;
      const error = 'адрес исходного портала изменился перед заморозкой, проверьте DNS';
      savePlan({ phase: 'needs-check', error });
      throw new MigrationError(error);
    };
    try {
      // Повторная проверка под замком, если отдельный аварийный процесс
      // был запущен до того, как служба увидела завершившуюся подготовку.
      if (automatic && !planned && ['preparing', 'prepared', 'finishing'].includes(plannedState?.get('job')?.phase)) {
        display('Уже есть плановая смена. Отдельный аварийный заказ пропущен.');
        return { ok: false };
      }
      if (planned) {
        const pending = plannedState?.get('job');
        const expected = { prepare: 'preparing', finish: 'finishing' }[planned.stage];
        if (!expected || !config.rotation.enabled || pending?.phase !== expected || pending.at !== planned.at ||
            pending.key !== rotationKey(config, state) || (finishPlanned && (pending.freezeStarted || !providerList().includes(pending.server?.provider)))) {
          throw new MigrationError('эта плановая смена уже не актуальна');
        }
        if (finishPlanned && now() < pending.at) {
          const outage = state.get('monitor');
          if (!earlyFinishDue(config, outage, now()) || !pending.outageSince || outage.since !== pending.outageSince) {
            plannedState.set('job', { ...pending, phase: 'prepared', outageSince: null });
            return { ok: true, prepared: true };
          }
          reason = `досрочный по расписанию (из РФ сервер недоступен ${Math.floor((now() - outage.since) / MIN)} мин)`;
        }
        job = pending;
      }
      const stage = planned ? ` — ${planned.stage === 'prepare' ? 'подготовка' : 'переключение'} на ${msk(planned.at)}` : '';
      const logId = journal.start(`Переезд ${reason}${stage}`, job?.logId);
      if (job) job = { ...job, logId };
      state.set('migration', { phase: 'start', reason, logId, startedAt: started, updatedAt: now(), error: null, ...(job?.server ? { server: job.server.name, provider: job.server.provider, ip: job.server.ip, orderNumber: job.orderNumber, tariff: job.tariff } : {}) });
      const latest = backups.latest();
      if (latest) journal.write(`Бэкап — ${basename(latest.file)}, ${latest.size} байт`);
      if (!latest && !finishPlanned) throw new MigrationError('На диспетчере нет ни одного бэкапа — переезжать не с чего');
      const oldIp = await resolves();
      if (oldIp) state.set('migration', { ...state.get('migration'), oldIp });
      let oldServer = null;
      for (const name of providerList()) {
        if (oldServer || !oldIp) break;
        const matches = (await clouds[name].servers().catch((err) => {
          journal.write(`${NAMES[name]} — не удалось получить список VPS: ${err.message}`);
          return [];
        })).filter((x) => x.ip === oldIp);
        if (matches.length === 1) oldServer = { ...matches[0], provider: name };
      }
      const probe = await monitor.probeServer();
      if (finishPlanned) {
        if (!oldIp || !probe.ip) return deferFinish('не удалось подтвердить IP старого портала');
        requireOriginalIp(oldIp);
        requireOriginalIp(probe.ip);
        if (probe.ok && now() < job.at) return deferFinish('портал снова доступен до срока');
        if (!probe.ok && !(await monitor.selfOnline())) return deferFinish('нет связи у диспетчера');
      }
      if (planned && !finishPlanned && (!oldIp || !probe.ok || probe.ip !== oldIp)) {
        throw new MigrationError('исходный сервер недоступен или его адрес изменился — плановая смена остановлена');
      }
      say(`Переезд ${reason}. Сейчас: ${config.portalHost} → ${oldIp ?? '?'}${oldServer ? ` (${oldServer.name || oldServer.id}, ${NAMES[oldServer.provider]})` : ''}, из РФ ${probe.ok ? 'доступен' : `недоступен: ${probe.reason}`}. Хостеры по очереди: ${providerList().map((n) => NAMES[n]).join(' → ')}`);
      if (finishPlanned) {
        if (!probe.ok && job.outageSince && config.emergency?.enabled) {
          // Учитываем эту попытку для той же аварии, чтобы сбой finish не
          // привёл к ещё одной покупке сразу на следующей минуте.
          const previous = state.get('emergency');
          const attempts = previous?.outage === job.outageSince ? previous.attempt ?? 0 : 0;
          state.set('emergency', { outage: job.outageSince, startedAt: now(), attempt: attempts + 1 });
        }
        server = await preparedServer(job.server);
        if (server.ip === oldIp) throw new MigrationError('подготовленный VPS уже отвечает за имя портала');
        await root(server, 'test -s /home/deploy/family-vpn/.prepared', 'проверка подготовленного VPS', { timeoutMs: MIN });
        await notify(probe.ok
          ? `🚚 Плановая смена на ${msk(job.at)}: переключаю портал на подготовленный VPS ${server.name}.`
          : `🚨 Из РФ портал недоступен. Использую подготовленный VPS ${server.name} без нового заказа. Для переключения нужен финальный бэкап.`);
      } else {
        await notify(`🚚 Переезд ${reason}: заказываю новый сервер (${providerList().map((n) => NAMES[n]).join(', затем ')}). Сообщу, когда он будет готов.`);
        // 1–2. Заказ и подготовка, пока старый сервер работает.
        server = await orderServer({ planned: Boolean(planned) });
        say(`✓ Сервер готов: ${server.name} у ${NAMES[server.provider]}, IP ${server.ip} (через ${elapsed()})`);
        phase('prepare');
        await bootstrap(server);
        say('Подготовка нового сервера (restore.sh --prepare)…');
        await restore(server, '--prepare', await reseal({ 'backup.tar.gz.age': readFileSync(latest.file) }));
        say('✓ Новый сервер подготовлен: AmneziaWG с прежними ключами');
        if (planned) {
          const expiresAt = Math.max(now(), job.at) + 2 * HOUR;
          orders.track(server.name, { until: expiresAt, purpose: 'migration', provider: server.provider, id: server.id,
            purchasedAt: server.orderedAt, paidUntil: server.paidUntil });
          phase('prepared');
          const { orderNumber, tariff } = state.get('migration');
          savePlan({ phase: 'prepared', server: identity(server), orderNumber, tariff, zomroTariff: server.zomroTariff, oldIp, expiresAt });
          await notify(`✓ VPS ${server.name} подготовлен к плановой смене на ${msk(job.at)}. До переключения портал остаётся на старом VPS.`);
          return { ok: true, prepared: true };
        }
      }

      // 3. заморозка старого — напрямую, иначе через новый сервер
      if (finishPlanned) {
        const confirmed = await resolves();
        if (!confirmed) return deferFinish('не удалось повторно подтвердить IP перед заморозкой');
        requireOriginalIp(confirmed);
      }
      phase('freeze');
      if (finishPlanned) savePlan({ freezeStarted: true });
      let final = null;
      for (const [how, options] of [['напрямую', {}], ['через новый сервер', { proxy: viaNew(server) }]]) {
        journal.write(`Пробую заморозить старый сервер — ${how}`);
        if (finishPlanned) freezeAttempts.push(options);
        try {
          final = await backups.freeze(options);
          frozen = options;
          say(`✓ Старый сервер заморожен (${how}): финальный бэкап и сертификаты получены`);
          break;
        } catch (err) {
          say(`  заморозить ${how} не вышло: ${err.message}`);
        }
      }
      let sealed;
      if (final) {
        sealed = await reseal({ 'backup.tar.gz.age': readFileSync(final.backup), 'caddy.tar.gz.age': readFileSync(final.caddy) });
      } else {
        // старый сервер не отвечает ни из РФ, ни из-за рубежа — значит, он мёртв: с последнего бэкапа
        if (finishPlanned) throw new MigrationError('старый сервер не замораживается или не отдал финальный бэкап напрямую и через подготовленный VPS — плановая смена остановлена');
        if (probe.ok) throw new MigrationError('старый сервер доступен из РФ, но не замораживается — переезд остановлен, чтобы не было двух ботов. Обновите портал на старом сервере');
        say(`⚠️ Старый сервер не отвечает — переезжаю с последнего бэкапа (${latest.file.split('/').at(-1)})`);
        await notify(`⚠️ Старый сервер не отвечает ни из РФ, ни из-за рубежа — переезжаю с последнего бэкапа. Изменения после него (если были) потеряются.`);
        sealed = await reseal({ 'backup.tar.gz.age': readFileSync(latest.file) });
      }

      // 4. портал, имена, Caddy — на новом
      phase('finish');
      say('Перенос портала и имён (restore.sh --finish)…');
      let restored;
      let restoreStarted = false;
      try {
        restored = await restore(server, '--finish', sealed, () => { restoreStarted = true; });
      } catch (err) {
        // имена DuckDNS переносятся на шаге 7/7: упало там — они, может быть, уже на новом (DNS
        // ещё может отдавать старый IP). Тогда не откатывать: старый портал проснулся бы вторым ботом
        if (finishPlanned || config.rotation.intervalHours) {
          // При обрыве SSH удалённая команда могла продолжиться. Без подтверждённой
          // остановки до шага смены имён сохраняем оба VPS для проверки.
          namesMoved = restoreStarted && (!/код 1\b[\s\S]*Остановка на шаге «[1-6]\/7\b/.test(err.message) || (await resolves()) !== oldIp);
        } else {
          namesMoved = /7\/7/.test(err.message) || (await resolves()) === server.ip;
        }
        throw err;
      }
      namesMoved = true;
      const switchedAt = now();
      // новый сервер — рабочий: из учёта брошенных заказов его вычеркнуть
      orders.done(server.name);

      // 5. проверка из РФ
      phase('verify');
      const names = /^DNS_NAMES ([\w.-]+) ([\w.-]+)\r?$/m.exec(restored);
      if (names?.[1] !== config.portalHost || !names?.[2]) throw new MigrationError('не удалось подтвердить имена портала и VPN после восстановления');
      const verifyDeadline = now() + 15 * MIN;
      let seen = null;
      let reachable = false;
      for (;;) {
        seen = await monitor.probeServer();
        const vpnIp = seen.ok && seen.ip === server.ip ? await resolves(names[2]) : null;
        journal.write(`Проверка из РФ — ${config.portalHost} → ${seen.ip ?? '?'}, ${seen.ok ? 'портал отвечает' : seen.reason ?? 'нет ответа'}, ${names[2]} → ${vpnIp ?? '?'}, ожидается ${server.ip}`);
        reachable = seen.ok && seen.ip === server.ip && vpnIp === server.ip;
        if (reachable || now() >= verifyDeadline) break;
        await wait(30000);
      }
      if (!reachable) throw new MigrationError('портал и имя VPN не подтвердили переход на новый VPS из РФ');
      say(reachable ? `✓ Из РФ: ${config.portalHost} → ${server.ip}, портал отвечает` : `⚠️ Из РФ новый сервер пока не виден: ${seen.reason ?? `имя ведёт на ${seen.ip}`}`);
      await backups.trustHost();
      const pulled = await backups.pull();
      if (!pulled.ok) throw new MigrationError(`не получен бэкап с нового VPS: ${pulled.error}`);
      say(pulled.ok ? '✓ Бэкап с нового сервера получен' : `⚠️ Бэкап с нового сервера не получен: ${pulled.error}`);
      // ключ диспетчера у root больше не нужен
      await rootSshRetry(server, `sed -i '/${MARK}/d' /root/.ssh/authorized_keys`, { timeoutMs: MIN });

      // 6. старый сервер — на удаление после переподключения семьи
      let oldNote = '';
      if (oldServer && (oldServer.provider !== server.provider || oldServer.id !== server.id)) {
        if (oldServer.ours) {
          const current = state.get('rotation')?.server;
          const same = current?.provider === oldServer.provider && current.id === oldServer.id;
          const paidUntil = oldServer.provider === 'zomro'
            ? firstDeadline({ paidUntil: oldServer.paidUntil ?? (same ? current.paidUntil : null) }, same ? current.orderedAt : null) : null;
          const normal = now() + config.migration.keepOldHours * HOUR;
          const until = config.rotation.intervalHours && paidUntil ? Math.max(now(), Math.min(normal, paidUntil - HOUR)) : normal;
          orders.track(oldServer.name, { until, purpose: 'old', provider: oldServer.provider, id: oldServer.id,
            paidUntil, replacement: { ...identity(server), vpnHost: names[2] } });
          oldNote = config.rotation.intervalHours ? `Удаление ${oldServer.name} с ${msk(until)}. ${paidUntil ? 'Предел оплаты ' + msk(paidUntil) : 'Срок оплаты неизвестен, проверьте продление.'}`
            : `Старый сервер ${oldServer.name} удалю через ${config.migration.keepOldHours} ч.`;
        } else {
          oldNote = `Старый сервер ${oldServer.name || oldServer.id} (id ${oldServer.id}) создан не диспетчером — удалите его сами: в кабинете Zomro или командой remove ${oldServer.id} --yes --foreign.`;
        }
      }
      state.set('rotation', { lastAt: now(), switchedAt, vpnHost: names[2], server: identity(server), previous: oldServer ? identity(oldServer) : null });
      phase('done', { finishedAt: now() });
      if (finishPlanned) savePlan({ phase: 'done' });
      const tariff = finishPlanned ? job.zomroTariff : server.zomroTariff;
      if (reachable && server.provider === 'zomro' && tariff && saveStats(() => stats.prefer(tariff))) {
        journal.write(`Zomro — запомнил тариф ${tariff.pricelist} в ДЦ ${tariff.datacenter} для следующего переезда`);
      }
      say(`✓ Переезд закончен за ${elapsed()}. ${oldNote}`);
      await notify(`✅ Переезд ${reason} закончен за ${elapsed()}: ${config.portalHost} → ${server.ip} (${server.name}).${reachable ? '' : ' ⚠️ Из РФ новый сервер пока не виден — проверьте через 15 минут.'} Семье: выключить и включить VPN. ${oldNote}`);
      return { ok: true, server, reachable };
    } catch (err) {
      journal.failed();
      if (planned && !job) throw err;
      const message = journal.redact(err.message);
      say(`✗ ${message}`);
      state.set('migration', { ...(state.get('migration') ?? {}), phase: 'failed', error: message, updatedAt: now(), needsCheck: namesMoved });
      if (job?.phase === 'needs-check') {
        await notify(`⚠️ Плановая смена остановлена: ${message}. Оба VPS сохранены.`);
        throw err;
      }
      if (namesMoved) {
        if (server) orders.done(server.name);
        if (finishPlanned) savePlan({ phase: 'needs-check', error: message });
        await notify(finishPlanned
          ? `⚠️ Плановая смена требует проверки DNS и работы портала: ${message}. Оба VPS сохранены.`
          : `⚠️ Переезд: имена уже на новом сервере ${server?.ip}, но не всё прошло гладко: ${message}. Откатывать нечего — проверьте портал и бота.`);
        throw err;
      }
      // откат: старый — разморозить, новый — удалить
      let restoredOld = false;
      let unfreezeError = null;
      for (const route of frozen ? [frozen] : freezeAttempts) {
        try {
          await backups.unfreeze(route);
          say('↩ Старый сервер разморожен');
          restoredOld = true;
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
        await notify(`⚠️ Переезд не удался, и старый сервер не разморозился: ${unfreezeError.message}. Бот и сайт остановлены — выполните unfreeze.`);
      }
      // неудачные заказы orderServer убрал сам; здесь — готовый новый сервер
      const target = server;
      if (target) {
        try {
          await removeUnused(clouds[target.provider], target.provider, target);
        } catch (e) {
          say(`  новый сервер удалю позже (учёт заказов): ${e.message}`);
        }
      }
      if (planned) savePlan({ phase: 'failed', error: message });
      await notify(`⚠️ Переезд ${reason} не удался: ${message}. ${restoredOld ? 'Старый сервер снова работает.' : unfreezeError ? 'Старый сервер требует проверки.' : 'Старый сервер не трогали.'}`);
      throw err;
    } finally {
      journal.stop();
      unlock();
    }
  }

  return { migrate };
}

export { createMigration, MigrationError };
