import { ZomroError } from './zomro.js';

const list = (v) => v == null ? [] : Array.isArray(v) ? v : [v];
const value = (v) => String(v?.value ?? v?.$ ?? v ?? '').trim();

// Идентификаторы дополнений и их значений относятся к конкретному тарифу.
// Например, у 7920 в ДЦ 17 значение 320 означает только IPv6, а 321 даёт IPv4.
function orderTerms(form) {
  const fields = list(form?.slist);
  const candidates = [];
  for (const field of fields) {
    if (!/^addon_\d+$/.test(field?.name)) continue;
    for (const option of list(field.val)) {
      const label = value(option).replace(/<[^>]*>/g, ' ');
      if (!/\bIPv4\b/i.test(label) || /(?:без|нет|no|without|0\s*x?)\s*IPv4\b|IPv6\s*only|только\s*IPv6|IPv4\s*(?:off|disabled|нет)/i.test(label)) continue;
      const key = String(option?.key ?? '');
      if (/^[1-9]\d*$/.test(key)) candidates.push({ field: field.name, key });
    }
  }
  const selected = candidates.filter((c) => value(form[c.field]) === c.key);
  const ip = candidates.length === 1 ? candidates[0] : selected.length === 1 ? selected[0] : null;
  if (!ip) throw new ZomroError(candidates.length ? 'Неоднозначный выбор IPv4 в форме Zomro' : 'В форме Zomro не найден вариант с IPv4');

  const renewal = fields.find((f) => f?.name === 'autoprolong');
  const daily = list(renewal?.val).find((v) => String(v?.key) === '-50');
  if (!daily && (renewal || value(form.autoprolong) !== '-50')) throw new ZomroError('Zomro не предлагает автопродление на сутки');
  return { ip, autoprolong: '-50', price: dailyPrice(value(daily)) };
}

// В форме цена за день находится в подписи autoprolong. В instances сумма
// округлена, а период может отличаться даже у двух VPS одного тарифа.
function dailyPrice(text) {
  const match = String(text).match(/^\s*(\d+(?:[.,]\d+)?)\s*EUR\s*(?:за|\/|per)\s*(?:день|сутки|day)\s*$/i);
  return match ? match[1].replace(',', '.') : null;
}

// Признак отправки не равен готовности VPS. Даже при ok проверяем его в instances.
function orderReply(doc) {
  if (doc?.['lineitem.id'] != null) return 'в ответе есть позиция корзины, оплата не подтверждена';
  if (doc?.ok === 'ok' || doc?.ok === true) return null;
  if (!doc || !Object.keys(doc).length) return 'пустой ответ на заказ';
  return 'в ответе нет однозначного подтверждения заказа';
}

export { orderTerms, orderReply, dailyPrice };
