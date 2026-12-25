import { msk } from './schedule.js';

// Тариф для заказа при переезде. Перед заказом — проверка, можно ли заказать выбранный тариф прямо
// сейчас (форма заказа у Zomro, список тарифов у Aeza — только чтение). Нельзя (распродан, нет
// мест) — следующий по цене в том же дата-центре: сначала ближайшие дороже, потом дешевле.
// Ни одного — ошибка: переезд идёт к следующему хостеру. 25.11.2026 Zomro приняла заказ на
// тариф без свободных мест и 90 минут держала сервер «в сборке» — так время не теряется.
//
// Сетевой сбой Zomro не означает нехватку ресурсов. Не переключаем из-за него тариф.

const price = (t) => (typeof t.perDay === 'number' ? t.perDay : Infinity);
const MAX_MIGRATION_ORDERS = 2;
const ZOMRO_BUILD_LIMIT_MS = 20 * 60000;

// provider — 'zomro' | 'aeza', settings — config[provider]. При недоступном каталоге
// tariff может быть null. У Zomro образ проверяется и на исходном тарифе.
// stalled — фактически заказанный тариф зависшего VPS. Он мог отличаться от настройки.
async function chooseTariff({ provider, cloud, settings, stalled = null, preferred = null, blocked = new Map() }) {
  const selected = String(stalled ?? (provider === 'aeza' ? settings.product : settings.pricelist) ?? '');
  let list;
  try {
    list = await cloud.tariffs();
  } catch (err) {
    if (stalled || blocked.has(selected) || (preferred && preferred !== selected) ||
        (provider === 'zomro' && (err.temporary || ['auth', 'access'].includes(err.type)))) throw err;
    return { tariff: null, os: null, changed: false, skipped: [], warning: `тарифы не проверены (${err.message}) — заказываю выбранный` };
  }
  const chosen = list.find((t) => t.pricelist === selected && (provider !== 'zomro' || t.datacenter === String(settings.datacenter ?? ''))) ?? null;
  const datacenter = chosen?.datacenter ?? String(settings.datacenter ?? '');
  // Сначала проверяем последний успешный тариф, затем настройку и обычные
  // варианты по цене. После зависания отсчёт по цене идёт от неудачного заказа.
  const first = !stalled && preferred && preferred !== selected
    ? list.find(t => t.datacenter === datacenter && t.pricelist === preferred) : null;
  const same = list.filter((t) => t !== chosen && t !== first && t.datacenter === datacenter);
  const base = chosen ? price(chosen) : null;
  const up = same.filter((t) => base === null || price(t) >= base).sort((a, b) => price(a) - price(b));
  const down = base === null ? [] : same.filter((t) => price(t) < base).sort((a, b) => price(b) - price(a));
  const skipped = [];
  const checked = new Set();
  for (const t of [first, chosen, ...up, ...down]) {
    if (!t || checked.has(t.pricelist)) continue;
    if (provider === 'zomro') checked.add(t.pricelist);
    if (stalled && String(t.pricelist) === selected) continue;
    if (blocked.has(t.pricelist)) {
      skipped.push(`${t.pricelist} исключён до ${msk(blocked.get(t.pricelist))}`);
      continue;
    }
    let r;
    try {
      [r] = await cloud.check({ list: [t] });
    } catch (err) {
      if (provider === 'zomro' && (err.temporary || ['auth', 'access'].includes(err.type))) throw err;
      r = { ...t, can: false, reason: err.message };
    }
    if (r.can) {
      const changed = t !== chosen;
      const os = provider === 'zomro' || changed ? r.os?.id ?? null : null;
      return { tariff: t, os, changed, skipped, remembered: t === first };
    }
    skipped.push(`${t.name || t.pricelist} (${t.price || '?'}) — ${r.reason ?? 'нельзя заказать'}`);
  }
  const where = chosen?.datacenterName || list.find((t) => t.datacenter === datacenter)?.datacenterName || datacenter || '?';
  throw new Error(`в дата-центре ${where} сейчас нельзя заказать ни один тариф${skipped.length ? `: ${skipped.slice(0, 4).join('; ')}${skipped.length > 4 ? ` и ещё ${skipped.length - 4}` : ''}` : ''}`);
}

export { chooseTariff, MAX_MIGRATION_ORDERS, ZOMRO_BUILD_LIMIT_MS };
