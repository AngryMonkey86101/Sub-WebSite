// Выполняется внутри уже работающего диспетчера. Не используем createDispatcher:
// он создаёт каталоги и ключи. Берём только снимок и чистые расчёты расписания.
import { readFileSync, readdirSync, openSync, closeSync, readSync, fstatSync, constants } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from './src/config.js';
import { createOrders } from './src/orders.js';
import { createPlannedRotation } from './src/plannedRotation.js';

const config = loadConfig();
const dir = config.dataDir;
function load(filename, optional = false) {
  try {
    const data = JSON.parse(readFileSync(join(dir, filename), 'utf8'));
    return { get: key => data[key] ?? null };
  } catch (e) {
    if (optional && e.code === 'ENOENT') return { get: () => null };
    throw e;
  }
}
const state = load('state.json');
const storage = load('planned-rotation.json', true);
const orders = createOrders(dir);
const monitor = state.get('monitor') ?? {};
const backup = state.get('backup') ?? {};
const balance = state.get('balance') ?? {};
const migration = state.get('migration') ?? {};
const active = state.get('rotation')?.server;
const planned = createPlannedRotation({ config, state, storage, orders, billing: orders.billing, currentIp: () => monitor.ip });
const job = planned.status();
const schedule = planned.timetable();
const num = n => Number.isFinite(n) ? n : null;
const id = n => /^\d{1,12}$/.test(String(n)) ? String(n) : null;
const ip = s => /^(?:\d{1,3}\.){3}\d{1,3}$/.test(s) ? s : null;
const oneOf = (s, set) => set.split(' ').includes(s) ? s : null;
const cloud = s => oneOf(s, 'zomro aeza');
const phase = s => oneOf(s, 'start building ssh prepare preparing prepared freeze finish finishing verify done failed cancelled needs-check');
const reason = s => /аварийный/.test(s) ? 'Аварийный' : /по расписанию/.test(s) ? 'Плановый' : /по команде/.test(s) ? 'Ручной' : 'Переезд';

// Вывод SSH и ответы провайдеров могут содержать секреты. Из журнала берём
// только даты и распознанные события. Не передаём на ПК исходные строки.
function event(line) {
  const match = /^\[([0-9T:Z.-]{24})\] +(.*)$/.exec(line);
  if (!match) return;
  const at = Date.parse(match[1]);
  if (!Number.isFinite(at)) return;
  const text = match[2];
  const stage = /^Этап ([a-z-]+)/.exec(text);
  const order = /^Заказ ([12])\/2/.exec(text);
  const api = /^Zomro [a-z.]+.* — HTTP (\d{3})/.exec(text);
  const flag = /module_failed=(on|off|\?).*processingmodule_failed=(on|off|\?)/.exec(text);
  let title;
  if (stage && phase(stage[1])) title = 'Этап ' + stage[1];
  else if (order) title = 'Заказ ' + order[1] + ' из 2';
  else if (/^Переезд (по |аварийный|досрочный)/.test(text)) title = reason(text);
  else if (/Host key verification failed/.test(text)) title = 'Не совпал ключ SSH';
  else if (/EAI_AGAIN/.test(text)) title = 'Ошибка DNS';
  else if (/SSH.*(timed out|таймаут)/i.test(text)) title = 'Таймаут SSH';
  else if (/в очереди на удаление/.test(text)) title = 'VPS в очереди на удаление';
  else if (/не собрался за/.test(text)) title = 'Истекло время сборки';
  else if (flag) title = 'module_failed=' + flag[1] + ', processingmodule_failed=' + flag[2];
  else if (/меняю тариф/.test(text)) title = 'Замена тарифа';
  else if (api && api[1] !== '200') title = 'Zomro · HTTP ' + api[1];
  else if (/^✓ Бэкап с нового/.test(text)) title = 'Получен новый бэкап';
  else if (/^✓ Из РФ/.test(text)) title = 'Проверка из РФ пройдена';
  else if (/^✓ Переезд закончен/.test(text)) title = 'Переезд завершён';
  else if (/смена отменена|переезд отменён/.test(text)) title = 'Отменён';
  else if (/не удался|^✗/.test(text)) title = 'Ошибка переезда';
  return title && { at, title };
}
function history() {
  const path = join(dir, 'migration', 'history');
  let files;
  try { files = readdirSync(path, { withFileTypes: true }); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  return files.filter(f => f.isFile() && /^migrate-\d{13}\.log$/.test(f.name))
    .map(f => f.name).sort().reverse().slice(0, 10).flatMap(name => {
      let fd;
      try {
        fd = openSync(join(path, name), constants.O_RDONLY | constants.O_NOFOLLOW);
        const size = fstatSync(fd).size;
        const tail = Buffer.alloc(Math.min(size, 131072));
        const count = readSync(fd, tail, 0, tail.length, size - tail.length);
        const lines = tail.toString('utf8', 0, count).split('\n');
        const head = Buffer.alloc(512);
        const first = head.toString('utf8', 0, readSync(fd, head, 0, head.length, 0)).split('\n')[0];
        const events = lines.map(event).filter(Boolean);
        return [{ id: name.slice(8, 21), kind: reason(first), events: events.slice(-60),
          shortened: size > tail.length || events.length > 60 }];
      } catch (e) {
        if (e.code === 'ENOENT') return [];
        throw e;
      } finally { if (fd !== undefined) closeSync(fd); }
    });
}
const entries = orders.list();
console.log(JSON.stringify({
  v: 1, portal: config.portalHost,
  monitor: { status: oneOf(monitor.status, 'up down unknown'), checkedAt: num(monitor.checkedAt),
    offline: num(monitor.selfOfflineAt), ip: ip(monitor.ip), interval: config.checkInterval },
  active: { provider: cloud(active?.provider), id: id(active?.id), ip: ip(active?.ip) },
  backup: { at: num(backup.lastAt), size: num(backup.size), failed: !!backup.failedAt, interval: config.backupInterval },
  balance: { amount: num(balance.amount), currency: oneOf(balance.currency, 'EUR USD RUB UAH'), low: !!balance.low,
    at: num(balance.checkedAt), failed: !!balance.error },
  schedule: { enabled: schedule.enabled, hours: schedule.intervalHours, days: schedule.everyDays,
    time: schedule.at, overlap: schedule.overlapHours, last: num(schedule.lastAt), next: num(schedule.next),
    order: num(schedule.orderAt), paid: num(schedule.paidUntil), emergency: config.emergency.enabled,
    after: config.emergency.afterMin, providers: config.providers.map(cloud).filter(Boolean) },
  migration: { phase: phase(migration.phase), at: num(migration.updatedAt), kind: reason(migration.reason),
    order: num(migration.orderNumber), tariff: id(migration.tariff), ip: ip(migration.ip),
    attention: planned.needsAttention(), planned: phase(job?.phase), plannedAt: num(job?.at) },
  tariff: id(config.zomro?.pricelist), dc: id(config.zomro?.datacenter),
  entries: entries.slice(0, 200).map(e => ({ provider: cloud(e.provider), id: id(e.id),
    purpose: oneOf(e.purpose, 'old test pending migration manual'), until: num(e.until), paid: num(e.paidUntil),
    requested: num(e.deleteRequestedAt), building: e.status === 'building' })),
  count: entries.length, queueCount: entries.filter(e => e.purpose === 'manual').length, history: history()
}));
