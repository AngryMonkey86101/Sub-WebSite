#!/usr/bin/env bash
# Работает и с прежним диспетчером. Читает форму без подтверждения заказа.
set -eu
cd /root/sub-website/dispatcher
docker compose exec -T dispatcher node --input-type=module <<'JS'
import { loadConfig } from './src/config.js';
import { createZomro } from './src/zomro.js';
import { isIPv4 } from 'node:net';

const list = (v) => v == null ? [] : [v].flat();
const value = (v) => String(v?.value ?? v ?? '');
const safePrice = (v) => /^\d+([.,]\d+)? EUR (за|\/) (день|месяц)$/i.test(value(v)) ? value(v) : 'не распознана';
const allowed = new Set(['subaccount', 'instances', 'instances.order', 'instances.order.param']);
let status;
try {
  const settings = loadConfig().zomro;
  if (settings?.url !== 'https://api.zomro.com/') throw Error();
  const { pricelist, datacenter, os } = settings;
  const api = createZomro({ settings, fetch: async (url, opts) => {
    const body = opts.body;
    if (String(url) !== settings.url || !allowed.has(body.get('func')) ||
        [...body.keys()].some(k => !['out','lang','authinfo','func','period','datacenter','pricelist','sv_field'].includes(k))) throw Error();
    status = null;
    const r = await fetch(url, { ...opts, redirect: 'error' });
    status = r.status;
    return r;
  } });
  async function read(func, params = {}) {
    const doc = await api.call(func, params);
    console.log(func, params.sv_field ? 'загрузка ОС' : '', 'HTTP', status);
    return doc;
  }
  console.log('Zomro, тариф', pricelist, 'дата-центр', datacenter);
  const account = await read('subaccount');
  console.log('Поле баланса', list(account.elem).some(a => a.balance != null) ? 'есть' : 'не найдено');
  const rows = list((await read('instances')).elem);
  console.log('Серверов', rows.length, 'с IPv4', rows.filter(s => isIPv4(s.ip) && s.ip !== '0.0.0.0').length);
  for (const s of rows.filter(s => String(s.datacenter) === datacenter)) {
    const tariff = /^\d+$/.test(s.pricelist_id) ? s.pricelist_id : '?';
    console.log('Тариф', tariff, s.instance_status === 'active' ? 'активен' : 'не активен',
      s.instances_os === os ? 'ОС совпадает' : 'ОС не подтверждена', safePrice(s.cost));
  }
  const params = { period: '-50', datacenter };
  const catalog = await read('instances.order', params);
  const tariffs = list(catalog.list).flatMap(l => list(l.elem)).filter(t => t.pricelist);
  console.log('Тарифов', tariffs.length, tariffs.some(t => String(t.pricelist) === pricelist) ? 'текущий найден' : 'текущий не найден');
  const form = await read('instances.order.param', { ...params, pricelist });
  for (const field of list(form.slist)) {
    for (const opt of list(field.val)) {
      if (field.name === 'autoprolong' && String(opt.key) === '-50') console.log('autoprolong=-50', safePrice(opt));
      const ip = value(opt).match(/IPv[46]/i);
      if (/^addon_\d+$/.test(field.name) && /^\d+$/.test(opt.key) && ip) {
        console.log(field.name + '=' + opt.key, ip[0], value(form[field.name]) === String(opt.key) ? '(выбрано в форме)' : '');
      }
    }
  }
  const sv = await read('instances.order.param', { ...params, pricelist, sv_field: 'instances_os' });
  const images = doc => list(doc.slist).filter(f => f.name === 'instances_os').flatMap(f => list(f.val));
  console.log('Образов в форме', images(form).length, 'при догрузке', images(sv).length);
} catch {
  console.error('Проверка прервана.', status ? 'HTTP ' + status : 'Проверьте настройки и доступ к API Zomro.');
  process.exitCode = 1;
}
JS
