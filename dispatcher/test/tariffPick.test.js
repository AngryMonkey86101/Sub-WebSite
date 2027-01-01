import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseTariff } from '../src/tariffPick.js';

// Тариф перед заказом при переезде: выбранный нельзя — следующий по цене в том же дата-центре.

const T = (pricelist, perDay, datacenter = '17') => ({ provider: 'zomro', datacenter, datacenterName: datacenter === '17' ? 'Netherlands-3' : 'Germany-1', pricelist, name: `T${pricelist}`, price: `${perDay} EUR за день`, perDay });
const LIST = [T('7920', 0.31), T('7864', 0.36), T('7999', 0.45), T('8100', 0.4), T('7000', 0.2), T('8235', 0.29, '19')];
const settings = { pricelist: '7864', datacenter: '17', os: 'os-uuid' };

function cloudWith(cannot, { noImage = [], fail = false } = {}) {
  const checked = [];
  return {
    checked,
    tariffs: async () => {
      if (fail) throw new Error('Zomro недоступна (ETIMEDOUT)');
      return LIST;
    },
    check: async ({ list }) => list.map((t) => {
      checked.push(t.pricelist);
      if (noImage.includes(t.pricelist)) return { ...t, can: false, noImage: true, reason: 'форма открыта, номер образа ОС неизвестен' };
      return cannot.includes(t.pricelist) ? { ...t, can: false, reason: 'Zomro: нет свободных мест' } : { ...t, can: true, os: { id: `os-${t.pricelist}`, name: 'Ubuntu 24.04' } };
    })
  };
}

test('тариф: выбранный можно заказать — используем проверенный образ даже без смены тарифа', async () => {
  const cloud = cloudWith([]);
  const r = await chooseTariff({ provider: 'zomro', cloud, settings });
  assert.equal(r.changed, false);
  assert.equal(r.tariff.pricelist, '7864');
  assert.equal(r.os, 'os-7864');
  assert.deepEqual(cloud.checked, ['7864']);
});

test('замена Zomro в том же ДЦ — сначала по той же цене, затем от ближайшего дешевле до самого дешёвого, затем дороже', async () => {
  let cloud = cloudWith(['7864']);
  cloud.tariffs = async () => [...LIST, T('7700', 0.36)];
  let r = await chooseTariff({ provider: 'zomro', cloud, settings });
  assert.equal(r.changed, true);
  assert.equal(r.tariff.pricelist, '7700');
  assert.equal(r.os, 'os-7700');
  assert.deepEqual(cloud.checked, ['7864', '7700']);
  assert.match(r.skipped[0], /T7864 \(0\.36 EUR за день\) — Zomro: нет свободных мест/);

  cloud = cloudWith(['7864']);
  r = await chooseTariff({ provider: 'zomro', cloud, settings });
  assert.equal(r.tariff.pricelist, '7920');
  assert.deepEqual(cloud.checked, ['7864', '7920']);

  cloud = cloudWith(['7864', '7920', '7000']);
  r = await chooseTariff({ provider: 'zomro', cloud, settings });
  assert.equal(r.tariff.pricelist, '8100');
  assert.deepEqual(cloud.checked, ['7864', '7920', '7000', '8100']);
  assert.ok(!cloud.checked.includes('8235'), 'другой дата-центр не трогаем');
});

test('смена тарифа: исключаем все копии фактически зависшего тарифа, даже если он сам был заменой', async () => {
  const cloud = cloudWith(['7864']);
  cloud.tariffs = async () => [...LIST, T('8100', 0.4)];
  const r = await chooseTariff({ provider: 'zomro', cloud, settings, stalled: '8100',
    blocked: new Map([['7920', 86400000], ['7000', 86400000]]) });
  assert.equal(r.tariff.pricelist, '7999');
  assert.deepEqual(cloud.checked, ['7864', '7999']);
  await assert.rejects(chooseTariff({ provider: 'zomro', cloud: cloudWith([], { fail: true }), settings, stalled: '8100' }), /ETIMEDOUT/);
});

test('тариф: в дата-центре ничего нельзя — ошибка (переезд пойдёт к следующему хостеру)', async () => {
  const cloud = cloudWith(['7864', '8100', '7999', '7920', '7000']);
  await assert.rejects(chooseTariff({ provider: 'zomro', cloud, settings }), /в дата-центре Netherlands-3 сейчас нельзя заказать ни один тариф: T7864[\s\S]* и ещё 1/);
});

test('тариф: UUID в настройках не даёт разрешения на оплату без образа в каталоге', async () => {
  let r = await chooseTariff({ provider: 'zomro', cloud: cloudWith([], { noImage: ['7864'] }), settings });
  assert.equal(r.changed, true);
  assert.equal(r.tariff.pricelist, '7920');
  r = await chooseTariff({ provider: 'zomro', cloud: cloudWith(['7864', '7920', '7000'], { noImage: ['8100'] }), settings });
  assert.equal(r.tariff.pricelist, '7999');
  assert.equal(r.os, 'os-7999');

  r = await chooseTariff({ provider: 'zomro', cloud: cloudWith([], { fail: true }), settings });
  assert.equal(r.changed, false);
  assert.match(r.warning, /тарифы не проверены \(Zomro недоступна \(ETIMEDOUT\)\) — заказываю выбранный/);
});

test('тариф: при временной ошибке Zomro не выбираем более дорогой тариф', async () => {
  for (const method of ['tariffs', 'check']) {
    const cloud = cloudWith([]);
    let calls = 0;
    cloud[method] = async () => { calls++; throw Object.assign(new Error('EAI_AGAIN'), { temporary: true }); };
    await assert.rejects(chooseTariff({ provider: 'zomro', cloud, settings }), /EAI_AGAIN/);
    assert.equal(calls, 1);
  }
});

test('после срыва замены второй заказ снова проверяет настройку и сравнивает цены с ней', async () => {
  const cloud = cloudWith([]);
  const result = await chooseTariff({ provider: 'zomro', cloud, settings, stalled: '7920' });
  assert.equal(result.changed, true);
  assert.equal(result.os, 'os-7864');
  assert.deepEqual(cloud.checked, ['7864']);
  const sold = cloudWith(['7864']);
  sold.tariffs = async () => [...LIST, T('7123', 0.35)];
  const fallback = await chooseTariff({ provider: 'zomro', cloud: sold, settings, stalled: '7920' });
  assert.equal(fallback.tariff.pricelist, '7123', 'сравниваем с 0.36 из настроек, а не с 0.31 неудачной замены');
  assert.deepEqual(sold.checked, ['7864', '7123']);
});

test('если исходный тариф пропал или его цена неизвестна, из замен выбираем самую дешёвую с известной ценой', async () => {
  for (const original of [[], [T('7864', null)]]) {
    const cloud = cloudWith(['7864']);
    cloud.tariffs = async () => [...original, T('8300', null), T('7999', 0.45), T('7920', 0.31)];
    const result = await chooseTariff({ provider: 'zomro', settings, cloud });
    assert.equal(result.tariff.pricelist, '7920');
  }
});

test('блокировка действует на настройку, дубликаты и запасные тарифы, в том числе при сбое каталога', async () => {
  const blocked = new Map(['7920', '7864', '8100', '7999'].map(id => [id, 86400000]));
  const pick = (cloud, stalled) => chooseTariff({ provider: 'zomro', cloud, settings, blocked, stalled });
  const cloud = cloudWith([]);
  cloud.tariffs = async () => [...LIST, T('7920', 0.21)];
  assert.equal((await pick(cloud)).tariff.pricelist, '7000');
  assert.deepEqual(cloud.checked, ['7000']);
  blocked.set('7000', 86400000);
  await assert.rejects(pick(cloud), /исключён до/);
  await assert.rejects(pick(cloud, '8100'), /исключён до/);
  assert.deepEqual(cloud.checked, ['7000']);
  await assert.rejects(chooseTariff({ provider: 'zomro', cloud: cloudWith([], { fail: true }), settings, blocked }), /ETIMEDOUT/);
});

test('тариф Aeza: выбранный продукт распродан — следующий в той же локации', async () => {
  const list = [
    { provider: 'aeza', datacenter: '5', datacenterName: 'Нидерланды', pricelist: '41', name: 'NLs-1', price: '0.01 EUR за час', perDay: 0.24 },
    { provider: 'aeza', datacenter: '5', datacenterName: 'Нидерланды', pricelist: '42', name: 'NLs-2', price: '0.02 EUR за час', perDay: 0.48 },
    { provider: 'aeza', datacenter: '5', datacenterName: 'Нидерланды', pricelist: '40', name: 'NLs-0', price: '0.005 EUR за час', perDay: 0.12 },
    { provider: 'aeza', datacenter: '6', datacenterName: 'Германия', pricelist: '51', name: 'DEs-1', price: '0.01 EUR за час', perDay: 0.24 }
  ];
  const cloud = {
    tariffs: async () => list,
    check: async ({ list: l }) => l.map((t) => (t.pricelist === '41' ? { ...t, can: false, reason: 'распродан' } : { ...t, can: true, os: { id: '940' } }))
  };
  const r = await chooseTariff({ provider: 'aeza', cloud, settings: { product: '41', os: '' } });
  assert.equal(r.tariff.pricelist, '42');
  assert.equal(r.os, '940');
});
