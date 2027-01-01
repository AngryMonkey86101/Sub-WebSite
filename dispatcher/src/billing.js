import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOUR, MINUTE } from './config.js';
import { createState } from './state.js';
import { msk } from './schedule.js';
import { dailyPrice } from './zomroForm.js';

const DAY = 24 * HOUR;
const WINDOW = 30 * DAY;
const text = v => String(v?.value ?? v ?? '').trim();
const validId = id => /^\d{1,12}$/.test(id);
const clock = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;

// В ответах BILLmanager встречаются и дата со временем, и «Daily charges»
// с отдельными real_expiredate и i_expiretime. Не используем часовой пояс ОС.
export function expiry(x, offset = '+02:00') {
  const time = text(x.i_expiretime);
  if (/^(?:\d{10}|\d{13})$/.test(time)) return Number(time) * (time.length === 10 ? 1000 : 1);
  for (const raw of [x.expiredate, x.real_expiredate]) {
    const m = /^(\d{4}-\d\d-\d\d)(?:[ T](\d\d:\d\d(?::\d\d)?)(Z|[+-]\d\d:\d\d)?)?$/.exec(text(raw));
    if (!m) continue;
    const [, date, embedded, zone] = m;
    const hms = embedded?.length === 5 && time.startsWith(embedded + ':') && clock.test(time) ? time : embedded ?? time;
    if (!clock.test(hms)) continue;
    const at = Date.parse(`${date}T${hms}${zone ?? offset}`);
    if (Number.isFinite(at) && new Date(date).toISOString().slice(0, 10) === date) return at;
  }
  return null;
}

// Консервативный предел для первой оплаты. Продление не должно отодвигать
// уже назначенную смену или продлевать срок удаления предыдущего сервера.
export function firstDeadline(server, orderedAt) {
  const estimated = orderedAt ? orderedAt + DAY : null;
  const end = server?.paidUntil;
  if (!end || (orderedAt && end <= orderedAt)) return estimated;
  return estimated ? Math.min(end, estimated) : end;
}

const costUnits = raw => {
  const m = /^(-?\d{1,7}(?:[.,]\d{1,4})?)\s*EUR$/i.exec(text(raw));
  return m ? Math.round(Number(m[1].replace(',', '.')) * 10000) : null;
};
const euros = units => `${(units / 10000).toFixed(4)} EUR`;

// По одному событию на подтверждённый ID. Пробный заказ, обе попытки и
// подготовка учитываются один раз, даже если процесс переключения другой.
export function createBilling(dataDir, now = Date.now, log = console) {
  const dir = join(dataDir, 'billing');
  const cache = createState(dataDir, 'billing-watch.json');
  const read = () => cache.get('watch') ?? { servers: [], alerts: {} };

  function record(server, { at = now(), price, kind = 'order' } = {}) {
    const { provider, id, name, pricelist } = server;
    if (!['zomro', 'aeza'].includes(provider) || !validId(id) || !/^family-vpn-[a-z0-9-]{1,40}$/.test(name)) return;
    const amount = costUnits(`${price ?? dailyPrice(server.cost)} EUR`);
    const event = { at, provider, id: String(id), name, pricelist, amount, kind };
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const key = kind === 'order' ? 'order' : `renew-${at}`;
      writeFileSync(join(dir, `${provider}-${id}-${key}.json`), JSON.stringify(event), { flag: 'wx', mode: 0o600 });
    } catch (e) {
      if (e.code !== 'EEXIST') log.error?.(`Не удалось записать стоимость VPS ${id} (${e.code})`);
    }
  }

  function events(prune = false) {
    const rows = [];
    let files;
    try { files = readdirSync(dir); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    for (const name of files.filter(s => /^(zomro|aeza)-\d{1,12}-(order|renew-\d+)\.json$/.test(s))) {
      const path = join(dir, name);
      try {
        const row = JSON.parse(readFileSync(path, 'utf8'));
        if (row.at > now() - WINDOW && row.at <= now()) rows.push(row);
        else if (prune && row.at <= now() - WINDOW) unlinkSync(path);
      } catch (err) {
        if (err.code !== 'ENOENT') log.error?.('Ошибка чтения записи расхода VPS');
      }
    }
    return rows;
  }

  function currentExpiry(rotation, ip) {
    const ref = rotation?.server;
    if (ref && ref.provider !== 'zomro') return null;
    const found = read().servers.find(v => ref ? v.id === ref.id && v.name === ref.name : ip && ip === v.ip);
    const end = found?.paidUntil ?? ref?.paidUntil;
    return firstDeadline({ paidUntil: end }, ref?.orderedAt);
  }

  // Снимок записывает только служба. Не включаем чужие VPS с того же счёта.
  async function observe({ servers, rotation, ip, entries, job, interval, notify }) {
    const prev = read();
    const active = rotation?.server;
    const alerts = {};
    const next = [];
    const messages = [];
    const candidates = [...(servers ?? prev.servers)];
    // Потеря связи с панелью не должна гасить напоминание по ранее
    // известному сроку. Записи удалённых VPS уже исключены из entries.
    for (const v of [active, ...entries]) {
      if (v?.provider !== 'zomro' || !validId(v.id) || !v.name?.startsWith('family-vpn-') ||
          candidates.some(s => s.id === v.id)) continue;
      candidates.push({ ...v, ours: true });
    }
    for (const v of candidates) {
      if (!validId(v.id) || !v.ours || v.provider !== 'zomro') continue;
      const old = prev.servers.find(s => s.id === v.id && s.name === v.name);
      const entry = entries.find(e => e.provider === 'zomro' && (e.id ? e.id === v.id : e.name === v.name));
      const serving = (active?.provider === 'zomro' && active.id === v.id) || Boolean(ip && v.ip === ip);
      const prepared = job?.server?.provider === 'zomro' && job.server.id === v.id &&
        ['prepared', 'finishing', 'needs-check'].includes(job.phase);
      if (!serving && !entry && !prepared) continue;
      const paidUntil = v.paidUntil ?? old?.paidUntil ?? entry?.paidUntil ?? (serving ? active?.paidUntil : null);
      const orderedAt = (serving && active?.orderedAt) || entry?.purchasedAt || old?.orderedAt;
      const deadline = firstDeadline({ paidUntil }, orderedAt);
      next.push({ provider: 'zomro', id: v.id, name: v.name, ip: v.ip, ours: true, paidUntil, orderedAt, deadline });
      if (old?.paidUntil && paidUntil - old.paidUntil >= 23 * HOUR && dailyPrice(v.cost)) {
        record(v, { at: Math.min(now(), old.paidUntil), kind: 'renew' });
        if (entry || (serving && interval)) messages.push(`⚠️ Zomro VPS ${v.id} — срок по API сдвинулся до ${msk(paidUntil)}. Возможно автопродление. Проверьте расходы.`);
      }
      if (!deadline || deadline - now() > HOUR || (serving && !interval && !entry)) continue;
      const key = `${v.id}-${deadline}`;
      const level = now() >= deadline ? 2 : 1;
      alerts[key] = level;
      if ((prev.alerts[key] ?? 0) >= level) continue;
      const reason = serving ? 'Рабочий VPS сохранён.' : 'Удаление ещё не подтверждено.';
      const label = paidUntil === deadline ? 'срок по API' : 'расчётный срок';
      messages.push(`⚠️ Zomro VPS ${v.id} — ${level === 2 ? 'срок оплаты достигнут' : 'риск повторного списания'} (${label} ${msk(deadline)}). ${reason} Проверьте продление в кабинете.`);
    }
    cache.set('watch', { servers: next, alerts });
    for (const message of messages) await notify(message);
  }

  function urgent(entries, rotation, interval) {
    const near = at => at && at - now() <= HOUR + 10 * MINUTE;
    if (entries.some(e => e.deleteRequestedAt || near(e.paidUntil) || (e.purpose === 'old' && near(e.until)))) return true;
    if (interval && near(rotation?.server?.paidUntil)) return true;
    return read().servers.some(s => near(s.deadline) && (interval || entries.some(e => e.provider === 'zomro' && e.id === s.id)));
  }

  return { events, record, observe, currentExpiry, urgent };
}

// Читаем только expense. Суммы от провайдера не складываются с оценкой по
// форме заказа. Учитываем только расходы, однозначно связанные с нашими VPS.
export function expenseTotal(expenses, known, now, offset) {
  const seen = new Set();
  let units = 0;
  for (const x of expenses) {
    const id = text(x.id);
    const amount = costUnits(x.amount);
    const day = text(x.realdate);
    const at = expiry({ expiredate: day, i_expiretime: '00:00:00' }, offset);
    if (!validId(id) || seen.has(id) || amount === null || !at || at > now || at <= now - WINDOW) continue;
    if (x.notpayd && !/^0(?:[.,]0+)?(?:\s*EUR)?$/i.test(text(x.notpayd))) continue;
    const item = text(x.item ?? x.item_id);
    const names = text(x.locale_name ?? x.name).match(/\bfamily-vpn-[a-z0-9-]+\b/g) ?? [];
    if (!known.some(s => s.provider === 'zomro' && (item ? item === s.id : names.length === 1 && names[0] === s.name))) continue;
    seen.add(id);
    units += amount;
  }
  return { count: seen.size, units };
}

export async function showCosts({ billing, cloud, offset, out, now }) {
  const rows = billing.events();
  out('Расходы диспетчера за последние 30 дней');
  for (const provider of ['zomro', 'aeza']) {
    const subset = rows.filter(r => r.provider === provider);
    if (!subset.length) continue;
    const orders = subset.filter(r => r.kind === 'order').length;
    const missing = subset.filter(r => !Number.isSafeInteger(r.amount)).length;
    out(`${provider} — заказов ${orders}, замечено продлений ${subset.length - orders}, оценка по известным ценам ${euros(subset.reduce((sum, r) => sum + (r.amount ?? 0), 0))}, без цены ${missing}`);
  }
  if (!rows.length) out('В журнале пока нет записей.');
  if (cloud && rows.some(r => r.provider === 'zomro')) {
    try {
      const { count, units } = expenseTotal(await cloud.expenses(), rows, now(), offset);
      out(count ? `В ответе Zomro найдено списаний по этим VPS: ${count}, сумма ${euros(units)}.` : 'В ответе Zomro нет однозначно сопоставленных списаний.');
    } catch {
      out('История списаний Zomro недоступна. Проверьте расходы в кабинете.');
    }
  }
  out('Оценка и найденные списания показываются отдельно. При неполном ответе хостера итог может отличаться.');
  return 0;
}
