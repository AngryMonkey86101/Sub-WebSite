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

// provider — 'zomro' | 'aeza'; settings — config[provider]; итог: null (проверить не вышло) или
// { tariff, os, changed, skipped }. У Zomro образ проверяется и на исходном тарифе.
// stalled — фактически заказанный тариф зависшего VPS. Он мог отличаться от настройки.
async function chooseTariff({ provider, cloud, settings, stalled = null }) {
  const selected = String(stalled ?? (provider === 'aeza' ? settings.product : settings.pricelist) ?? '');
  let list;
  try {
    list = await cloud.tariffs();
  } catch (err) {
    if (stalled || (provider === 'zomro' && (err.temporary || ['auth', 'access'].includes(err.type)))) throw err;
    return { tariff: null, os: null, changed: false, skipped: [], warning: `тарифы не проверены (${err.message}) — заказываю выбранный` };
  }
  const chosen = list.find((t) => t.pricelist === selected && (provider !== 'zomro' || t.datacenter === String(settings.datacenter ?? ''))) ?? null;
  const datacenter = chosen?.datacenter ?? String(settings.datacenter ?? '');
  const same = list.filter((t) => t !== chosen && t.datacenter === datacenter);
  const base = chosen ? price(chosen) : null;
  const up = same.filter((t) => base === null || price(t) >= base).sort((a, b) => price(a) - price(b));
  const down = base === null ? [] : same.filter((t) => price(t) < base).sort((a, b) => price(b) - price(a));
  const skipped = [];
  for (const t of [...(chosen ? [chosen] : []), ...up, ...down]) {
    if (stalled && String(t.pricelist) === selected) continue;
    let r;
    try {
      [r] = await cloud.check({ list: [t] });
    } catch (err) {
      if (provider === 'zomro' && (err.temporary || ['auth', 'access'].includes(err.type))) throw err;
      r = { ...t, can: false, reason: err.message };
    }
    // у Zomro в форме бывает без списка образов: тогда — образ из настроек (тот же дата-центр)
    const imageUnknown = !r.can && r.noImage && settings.os;
    if (r.can || imageUnknown) {
      const changed = t !== chosen;
      const os = provider === 'zomro' || changed ? (r.can ? r.os?.id ?? null : settings.os) : null;
      return { tariff: t, os, changed, skipped };
    }
    skipped.push(`${t.name || t.pricelist} (${t.price || '?'}) — ${r.reason ?? 'нельзя заказать'}`);
  }
  const where = chosen?.datacenterName || list.find((t) => t.datacenter === datacenter)?.datacenterName || datacenter || '?';
  throw new Error(`в дата-центре ${where} сейчас нельзя заказать ни один тариф${skipped.length ? `: ${skipped.slice(0, 4).join('; ')}${skipped.length > 4 ? ` и ещё ${skipped.length - 4}` : ''}` : ''}`);
}

export { chooseTariff, MAX_MIGRATION_ORDERS, ZOMRO_BUILD_LIMIT_MS };
