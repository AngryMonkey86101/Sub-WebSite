import { msk } from './schedule.js';

// Тариф для заказа при переезде. Перед заказом — проверка, можно ли заказать выбранный тариф прямо
// сейчас (форма заказа у Zomro, список тарифов у Aeza — только чтение). Нельзя (распродан, нет
// мест) — замена в том же дата-центре. Для Zomro сначала та же цена, затем дешевле,
// потом дороже. Цену сравниваем с настройкой даже при повторном заказе.
// Ни одного — ошибка: переезд идёт к следующему хостеру. 25.11.2026 Zomro приняла заказ на
// тариф без свободных мест и 90 минут держала сервер «в сборке» — так время не теряется.
//
// Сетевой сбой Zomro не означает нехватку ресурсов. Не переключаем из-за него тариф.

const price = (t) => (Number.isFinite(t?.perDay) ? t.perDay : Infinity);
const MAX_MIGRATION_ORDERS = 2;
const ZOMRO_BUILD_LIMIT_MS = 20 * 60000;

function alternatives(provider, chosen, others) {
  const base = price(chosen);
  const ascending = (a, b) => price(a) - price(b);
  // Если тариф исчез из каталога или у него нет цены, начинаем с самой низкой известной.
  if (!Number.isFinite(base)) return others.sort(ascending);
  const equal = others.filter(t => price(t) === base);
  const cheaper = others.filter(t => price(t) < base).sort((a, b) => price(b) - price(a));
  const higher = others.filter(t => price(t) > base).sort(ascending);
  return provider === 'zomro' ? [...equal, ...cheaper, ...higher] : [...equal, ...higher, ...cheaper];
}

// provider — 'zomro' | 'aeza', settings — config[provider]. При недоступном каталоге
// tariff может быть null. У Zomro образ проверяется и на исходном тарифе.
// stalled — фактически заказанный тариф зависшего VPS. Он мог отличаться от настройки.
async function chooseTariff({ provider, cloud, settings, stalled = null, blocked = new Map() }) {
  const selected = String((provider === 'aeza' ? settings.product : settings.pricelist) ?? '');
  let list;
  try {
    list = await cloud.tariffs();
  } catch (err) {
    if (stalled || blocked.has(selected) ||
        (provider === 'zomro' && (err.temporary || ['auth', 'access'].includes(err.type)))) throw err;
    return { tariff: null, os: null, changed: false, skipped: [], warning: `тарифы не проверены (${err.message}) — заказываю выбранный` };
  }
  const chosen = list.find((t) => t.pricelist === selected && (provider !== 'zomro' || t.datacenter === String(settings.datacenter ?? ''))) ?? null;
  const datacenter = chosen?.datacenter ?? String(settings.datacenter ?? '');
  const same = list.filter(t => t !== chosen && t.datacenter === datacenter);
  const skipped = chosen ? [] : [`тариф ${selected} отсутствует в каталоге`];
  const checked = new Set();
  for (const t of [chosen, ...alternatives(provider, chosen, same)]) {
    if (!t || checked.has(t.pricelist)) continue;
    if (provider === 'zomro') checked.add(t.pricelist);
    if (t.pricelist === stalled) continue;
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
      // Если первый заказ был заменой, исходный тариф мог снова появиться ко второй попытке.
      const changed = t.pricelist !== (stalled ?? selected);
      const os = provider === 'zomro' || changed ? r.os?.id ?? null : null;
      return { tariff: t, os, changed, skipped };
    }
    skipped.push(`${t.name || t.pricelist} (${t.price || '?'}) — ${r.reason ?? 'нельзя заказать'}`);
  }
  const where = chosen?.datacenterName || list.find((t) => t.datacenter === datacenter)?.datacenterName || datacenter || '?';
  throw new Error(`в дата-центре ${where} сейчас нельзя заказать ни один тариф${skipped.length ? `: ${skipped.slice(0, 4).join('; ')}${skipped.length > 4 ? ` и ещё ${skipped.length - 4}` : ''}` : ''}`);
}

export { chooseTariff, MAX_MIGRATION_ORDERS, ZOMRO_BUILD_LIMIT_MS };
