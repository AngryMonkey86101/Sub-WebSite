import { mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isZomroBuilding } from './zomro.js';
import { createBilling, firstDeadline } from './billing.js';

// Учёт серверов, которые нужно будет удалить. Два вида записей:
//
//   заказ диспетчера (по имени family-vpn-…) — для Zomro пишется до отправки заказа. Zomro собирает
//   сервер долго, заказ может прерваться: оборвалась сессия с тестом, перезапустился контейнер,
//   сервер появился в списке уже после того, как его перестали ждать. Когда срок записи (until)
//   выходит, служба удаляет такой сервер сама. Принятый в работу сервер из учёта вычёркивается;
//
//   очередь на удаление (purpose: manual, по номеру у хостера) — серверы из меню
//   и брошенные заказы. Пока сервер собирается, хостер удалить его не даёт — служба следит
//   за состоянием и удаляет, как только можно. Сюда можно поставить и сервер, созданный не
//   диспетчером, — только явно (foreign).
//
// У каждой записи — последнее, что о ней известно (checkedAt, status, error): меню это показывает.
// Каждая запись — отдельный файл: команды (cli.js) и служба (index.js) — разные процессы.

const DAY = 24 * 60 * 60 * 1000;
const SAFE = /^family-vpn-[a-z0-9-]{1,40}$/;
const MANUAL = /^manual-(zomro|aeza)-\d{1,12}$/;
// пока сервер в этих состояниях, хостер его не удалит — ждём без шума
const BUILDING = /activation|building|creating|install|processing|pending|wait|new|order/i;

// Не подменять известный id одноимённым VPS. Пока id нет, сверяем
// параметры из заявки. При неоднозначности не разрешаем удаление.
function lookupOrder(servers, entry) {
  const matches = servers.filter((s) => entry.id ? s.id === entry.id : s.name === entry.name);
  const [server] = matches;
  const conflict = matches.length > 1 || (server && (
    (entry.pricelist && server.pricelist !== entry.pricelist) ||
    (entry.datacenter && server.datacenter !== entry.datacenter) ||
    ((entry.purpose !== 'manual' || entry.name) && entry.id && server.name !== entry.name)
  ));
  return { server, conflict };
}

function createOrders(dataDir, { now = () => Date.now() } = {}) {
  const dir = join(dataDir, 'orders');
  const billing = createBilling(dataDir, now);
  const keyOf = (entry) => (entry.purpose === 'manual' ? `manual-${entry.provider}-${entry.id}` : entry.name);
  const file = (key) => {
    if (!SAFE.test(key) && !MANUAL.test(key)) throw new Error(`Странное имя записи: ${key}`);
    return join(dir, `${key}.json`);
  };

  function write(entry, flag = 'w') {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file(keyOf(entry)), `${JSON.stringify(entry)}\n`, { mode: 0o600, flag });
  }

  // Запись без пароля. Другой процесс не должен перезаписать одноимённый заказ.
  function reserve(name, { until, provider, pricelist, datacenter, price }) {
    const pending = list().find((e) => e.provider === provider && e.purpose === 'pending' && e.until > now());
    if (pending) throw new Error(`Итог заказа ${pending.name} ещё неизвестен. Проверьте кабинет Zomro перед новым заказом`);
    write({ name, purpose: 'pending', provider, pricelist, datacenter, price, orderedAt: now(), purchasedAt: now(), until }, 'wx');
  }

  // заказ диспетчера; provider — у какого хостера (zomro, aeza): удалять — там же
  function track(name, { until, purpose = 'test', provider = 'zomro', id = null, paidUntil, purchasedAt, price, replacement }) {
    write({ name, purpose, provider, ...(id ? { id: String(id) } : {}), orderedAt: now(), until, paidUntil, purchasedAt, price, replacement });
  }

  // В очередь на удаление по номеру у хостера.
  function enqueue({ provider, id, name = '', foreign = false, fromTest = false, paidUntil, deleteRequestedAt },
    { exclusive = false, status } = {}) {
    if (!['zomro', 'aeza'].includes(provider) || !/^\d{1,12}$/.test(String(id))) throw new Error('Нужны хостер (zomro, aeza) и номер сервера');
    write({ purpose: 'manual', provider, id: String(id), name, foreign: Boolean(foreign), orderedAt: now(), until: now(), paidUntil, deleteRequestedAt,
      ...(status ? { status, checkedAt: now() } : {}), ...(fromTest ? { fromTest: true } : {}) }, exclusive || fromTest ? 'wx' : 'w');
  }

  function done(name) {
    rmSync(file(name), { force: true });
  }

  const dequeue = (provider, id) => rmSync(file(`manual-${provider}-${id}`), { force: true });

  function list() {
    let names;
    try {
      names = readdirSync(dir).filter((f) => f.endsWith('.json'));
    } catch {
      return [];
    }
    const out = [];
    for (const f of names) {
      try {
        const entry = JSON.parse(readFileSync(join(dir, f), 'utf8'));
        if (entry?.purpose === 'manual' ? MANUAL.test(keyOf(entry)) : SAFE.test(entry?.name ?? '')) out.push(entry);
      } catch {
        // испорченная запись — не повод останавливать уборку
      }
    }
    return out.sort((a, b) => a.orderedAt - b.orderedAt);
  }

  const queue = () => list().filter((e) => e.purpose === 'manual');

  function found(server, tracking) {
    const paidUntil = server.provider === 'zomro' ? firstDeadline(server, tracking.purchasedAt) : undefined;
    track(server.name, { ...tracking, id: server.id, paidUntil });
    billing.record(server, { at: tracking.purchasedAt, price: tracking.price });
  }

  // Тест всегда требует известного ID. Только уборка может передать старый заказ
  // переезда без ID после однозначной сверки со списком Zomro в stalledServer.
  const queueStalledTest = (server, options) => queueStalled(server, null, options);

  function queueStalled(server, expected, { protects = () => false, finished = false } = {}) {
    const { id, name, provider } = server;
    if (provider !== 'zomro' || !server.ours || !SAFE.test(name) || !/^\d{1,12}$/.test(id) ||
        !isZomroBuilding(server.status) || protects(provider, server)) return false;
    const entries = list();
    const purpose = expected?.purpose ?? 'test';
    const entry = entries.find(e => e.provider === provider && e.purpose === purpose && e.name === name);
    if (!entry || (entry.id == null ? purpose !== 'migration' : entry.id !== id)) return false;
    // Пока проверяли API и DNS, другой процесс мог заменить или продлить заказ.
    if (expected && (expected.id !== entry.id || expected.orderedAt !== entry.orderedAt || expected.until !== entry.until)) return false;
    if (!finished && (!Number.isFinite(entry.until) || entry.until > now())) return false;
    if (entries.some(e => e.provider === provider && e.id === id && e !== entry && e.purpose !== 'manual')) return false;
    if (entries.some(e => e.provider === provider && e.name === name && e.id && e.id !== id)) return false;
    const existing = entries.find(e => e.provider === provider && e.id === id && e.purpose === 'manual');
    if (existing && (existing.name !== name || existing.foreign)) return false;
    // Сначала создаём очередь. При сбое записи исходный заказ остаётся на месте.
    if (!existing) {
      const paidUntil = firstDeadline({ paidUntil: server.paidUntil ?? entry.paidUntil }, entry.purchasedAt);
      enqueue({ provider, id, name, fromTest: purpose === 'test', paidUntil }, { exclusive: true, status: server.status });
    }
    done(name);
    return true;
  }

  // Уборка: записи с вышедшим сроком. Сервер нашёлся — удалить (собирается — подождать);
  // заказ диспетчера не нашёлся — ждать ещё сутки (мог застрять у хостера), потом забыть;
  // из очереди сервер исчез — значит, удалён (вами или хостером).
  // clouds — хостеры по имени ({ zomro, aeza }); cloud — один (прежний вызов, Zomro)
  async function sweep({ cloud = null, clouds = null, notify, log = console, protects = () => false,
    canRemove = async () => true, observed = {}, interval = false }) {
    const due = list().filter((entry) => {
      if (entry.until <= now()) return true;
      if (!interval || entry.purpose !== 'old' || entry.provider !== 'zomro') return false;
      const latest = observed.zomro?.find(s => s.id === entry.id && s.name === entry.name);
      return latest?.paidUntil && latest.paidUntil - 3600000 <= now();
    });
    if (!due.length) return { removed: [], forgotten: [], waiting: [] };
    const byName = clouds ?? { zomro: cloud };
    const lists = observed;
    const removed = [];
    const forgotten = [];
    const waiting = [];
    for (const entry of due) {
      const provider = entry.provider ?? 'zomro';
      const target = byName[provider];
      // хостер больше не настроен — запись не трогать: сервер, может быть, ещё стоит денег
      if (!target) continue;
      try {
        lists[provider] ??= await target.servers();
      } catch (err) {
        log.error?.(`Уборка: список серверов ${provider} не получен: ${err.message}`);
        continue;
      }
      const manual = entry.purpose === 'manual';
      const label = manual ? `${entry.name || entry.id} (id ${entry.id})` : entry.name;
      const { server, conflict } = lookupOrder(lists[provider], entry);
      const complete = rows => !entry.replacement || entry.replacement.provider !== provider ||
        rows.some(s => s.id === entry.replacement.id && s.name === entry.replacement.name);
      if (!server && !complete(lists[provider])) {
        waiting.push(label);
        continue;
      }
      if (conflict) {
        waiting.push(label);
        if (!entry.alerted) {
          write({ ...entry, alerted: now(), error: 'неоднозначное соответствие заказу' });
          await notify(`⚠️ Проверьте ${label} в кабинете хостера. Не удалось однозначно определить VPS для удаления.`);
        }
        continue;
      }
      if (server && protects(provider, server)) continue;
      const status = server?.status ?? null;
      if (server && (entry.purpose === 'pending' || entry.purchasedAt)) {
        billing.record(server, { at: entry.purchasedAt ?? entry.orderedAt, price: entry.price });
      }
      if (!server && (entry.deleteRequestedAt || entry.purpose === 'old')) {
        done(keyOf(entry));
        removed.push(label);
        await notify(`🗑 Сервер ${label} больше не числится у хостера. Удаление подтверждено.`);
        continue;
      }
      if (server && (/delet/i.test(status ?? '') || (entry.deleteRequestedAt && now() - entry.deleteRequestedAt < 10 * 60000))) {
        // Даже статус deleting ещё не подтверждает исчезновение VPS.
        write({ ...entry, checkedAt: now(), status, deleteRequestedAt: entry.deleteRequestedAt ?? now() });
        waiting.push(label);
        continue;
      }
      if (provider === 'zomro' && server && isZomroBuilding(status)) {
        if (manual && (server.ours || entry.foreign)) {
          write({ ...entry, checkedAt: now(), status, error: null });
          waiting.push(label);
          continue;
        }
        if (entry.purpose === 'migration' || (entry.purpose === 'test' && entry.id)) {
          waiting.push(label);
          if (!stalledServer(entry, lists[provider])) continue;
          try {
            if (!await canRemove(provider, server, entry) || !queueStalled(server, entry, { protects })) continue;
          } catch (err) {
            log.error?.(`Уборка: не удалось перенести ${label} в очередь на удаление: ${err.message}`);
            continue;
          }
          const kind = entry.purpose === 'test' ? 'Пробный VPS' : 'VPS незавершённого переезда';
          await notify(`🗑 ${kind} ${entry.name} (id ${server.id}) ещё собирается. Перенёс в очередь на удаление.`);
          continue;
        }
      }
      if (server && (server.ours || (manual && entry.foreign))) {
        try {
          if (!await canRemove(provider, server, entry) || protects(provider, server)) {
            waiting.push(label);
            continue;
          }
          const pending = { ...entry, id: server.id, checkedAt: now(), status, deleteRequestedAt: now() };
          await target.remove(server.id, { allow: manual && entry.foreign ? server.id : null, expectedName: server.name,
            guard: fresh => fresh.ip === server.ip && !protects(provider, fresh) });
          write(pending);
          let still;
          try {
            const fresh = await target.servers();
            lists[provider] = fresh;
            still = !complete(fresh) || fresh.some(s => s.id === server.id);
          } catch {
            still = true;
          }
          if (still) {
            waiting.push(label);
            continue;
          }
          done(keyOf(entry));
          removed.push(label);
          if (entry.purpose === 'old') await notify(`🗑 Удаление прежнего VPS ${label} (id ${server.id}) подтверждено хостером.`);
          else await notify(manual
            ? `🗑 Удалил сервер ${label}, ${server.ip ?? 'без IP'}, из очереди на удаление.`
            : `🧹 Удалил брошенный сервер ${entry.name} (id ${server.id}, ${server.ip ?? 'без IP'}): заказ не довели до конца, а сервер у хостера стоит денег.`);
        } catch (err) {
          log.error?.(`Уборка: ${label} не удалился: ${err.message}`);
          const building = BUILDING.test(status ?? '') || /не активн|not active|inactive/i.test(err.message);
          write({ ...entry, checkedAt: now(), status, error: building ? null : err.message });
          if (building) {
            waiting.push(label);
            // заказ диспетчера, который собирается дольше 6 часов, — сообщить один раз
            if (manual || entry.until + 6 * 60 * 60 * 1000 > now()) continue;
          }
          if (!entry.alerted) {
            write({ ...entry, checkedAt: now(), status, error: err.message, alerted: now() });
            await notify(`⚠️ Сервер ${label} не удалился: ${err.message}. Диспетчер будет пробовать дальше; если не выйдет — удалите его в кабинете хостера, он стоит денег.`);
          }
        }
      } else if (manual) {
        if (!server) {
          done(keyOf(entry));
          removed.push(label);
          await notify(`🗑 Сервер ${label} из очереди на удаление больше не числится у хостера.`);
        } else {
          write({ ...entry, checkedAt: now(), status, error: 'создан не диспетчером — поставьте в очередь с --foreign' });
        }
      } else if (entry.until + DAY <= now()) {
        done(keyOf(entry));
        forgotten.push(entry.name);
      }
    }
    return { removed, forgotten, waiting };
  }

  // Бросить заказ, который ещё собирается (отмена ожидания): нашёлся у хостера — в очередь на
  // удаление по номеру; ещё не виден — запись заказа с вышедшим сроком: уборка удалит его, когда
  // он появится. Возвращает, что сделано.
  async function abandon({ cloud, provider, name }) {
    const entry = list().find((e) => e.purpose !== 'manual' && e.provider === provider && e.name === name);
    const { server: found, conflict } = lookupOrder(await cloud.servers().catch(() => []), entry ?? { name });
    if (found && !conflict) {
      enqueue({ provider, id: found.id, name, paidUntil: firstDeadline(found, entry?.purchasedAt) });
      done(name);
      return { queued: true, id: found.id, status: found.status };
    }
    // После ошибки чтения или конфликта не теряем id, тариф и дата-центр.
    write({ orderedAt: now(), name, provider, ...entry, until: now(), purpose: 'abandoned' });
    if (conflict) throw new Error(`Нельзя однозначно определить ${name} для удаления. Проверьте кабинет хостера.`);
    return { queued: false };
  }

  return { reserve, track, found, billing, enqueue, dequeue, done, list, queue, sweep, abandon, queueStalledTest };
}

// Для старых записей переезда без ID имя должно встречаться ровно один раз.
// При известном ID исключаем также дубли имени с другим ID и наоборот.
function stalledServer(entry, servers) {
  if (entry.provider !== 'zomro' || !SAFE.test(entry.name)) return null;
  const { server, conflict } = lookupOrder(servers, entry);
  if (conflict || !server?.ours || server.provider !== 'zomro' || !/^\d{1,12}$/.test(server.id) ||
      !isZomroBuilding(server.status) || servers.some(s => s !== server && (s.id === server.id || s.name === entry.name))) return null;
  return server;
}

export { createOrders, stalledServer };
