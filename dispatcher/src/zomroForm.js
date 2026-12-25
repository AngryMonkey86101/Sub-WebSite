import { ZomroError } from './zomro.js';

const list = (v) => v == null ? [] : Array.isArray(v) ? v : [v];
const value = (v) => String(v?.value ?? v?.$ ?? v ?? '').trim();

// Поддержка Zomro подтвердила причину зависания двух заказов с этим образом.
// Даже если старый UUID остался в .env или в форме, повторно его не оплачиваем.
const retiredImage = '2140c514-fa2b-4b38-90e4-f9ff394245d1';

function publicImages(doc, { pricelist, datacenter }) {
  for (const [field, expected] of Object.entries({ pricelist, datacenter })) {
    const actual = value(doc?.[field]);
    if (/^\d+$/.test(actual) && actual !== String(expected)) throw new ZomroError(`Zomro вернула форму с другим ${field}`);
  }
  return list(doc?.slist).filter(f => f?.name === 'instances_os')
    .flatMap(f => list(f.val))
    .filter(v => (v?.depend == null || v.depend === 'pub') && !/^(on|true|1)$/i.test(v?.disabled))
    .map(v => ({ id: String(v?.key ?? ''), name: value(v) }))
    .filter(o => /^[\w.:-]{1,64}$/.test(o.id) && !/^(null|none|0|-1)$/i.test(o.id) && o.id.toLowerCase() !== retiredImage);
}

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

export { orderTerms, orderReply, dailyPrice, publicImages };
