import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCloud, newPassword, strongPassword, serverName, parsePrice, PREFIX } from '../src/cloud.js';
import { zomroTest } from '../src/zomroTest.js';
import { loadConfig, ConfigError } from '../src/config.js';
import { createOrders } from '../src/orders.js';
import { main } from '../src/cli.js';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Серверы у Zomro (этап 4) поверх поддельного BILLmanager, который ведёт себя как живой аккаунт:
// func=instances, заказ instances.order.param с sok=ok, сервер активируется не сразу, удаление.

const USER = 'user@example.com';
const PASSWORD = 'Zomro-Pa55';
const retired = '2140c514-fa2b-4b38-90e4-f9ff394245d1';
const ubuntu = 'ae9d9014-598d-4e2f-879b-656b49a732a5';
const catalogue = { slist: [{ $name: 'instances_os', val: [{ $key: ubuntu, $depend: 'pub', $: 'Ubuntu 24.04' }] }] };
const v = (x) => ({ $: String(x) });
const ipOptions = { $name: 'addon_7926', val: [{ $key: '320', $: 'IPv6' }, { $key: '321', $: 'IPv4' }] };
const renewal = { $name: 'autoprolong', val: [{ $msg: 'yes', $key: 'null', $: 'Отключено' }, { $key: '-50', $: '0.3051 EUR за день' }] };

// hidden — заказанные серверы пока не видны в списке (Zomro ещё обрабатывает заказ)
// busyWhileCreating — как живая Zomro: пока сервер собирается, удаление — «Услуга не активна»
function fakeZomro({ activateAfter = 2, deleteFails = false, balance = '4.1502 EUR', hidden = false, busyWhileCreating = false, forms = {}, serverOs = null, v2 = () => ({}) } = {}) {
  const flags = { hidden };
  const servers = [
    { id: '7232925', servername: 'proxyizi', ip: '77.1.2.3', instance_status: 'active', pricelist_id: '7864', datacenter: '17', cost: '6.95 EUR / Месяц' },
    { id: '7269056', servername: 'vless-2', ip: '45.1.2.3', instance_status: 'active', pricelist_id: '7920', datacenter: '17', cost: '0.31 EUR / День', ...(serverOs ? { instances_os: serverOs, os_distro: 'Ubuntu', os_version: '24.04' } : {}) }
  ];
  const orders = [];
  const deleted = [];
  let next = 7300000;
  let polls = 0;
  const fetch = async (url, init) => {
    const p = new URLSearchParams(init.body.toString());
    const reply = (doc) => new Response(JSON.stringify({ doc }), { status: 200 });
    if (p.get('authinfo') !== `${USER}:${PASSWORD}`) return reply({ error: { $type: 'auth', msg: v('auth') } });
    switch (p.get('func')) {
      case 'subaccount':
        return reply({ elem: { id: v(399236), balance: v(balance) } });
      case 'instances': {
        polls += 1;
        for (const s of servers) if (s.instance_status === 'creating' && polls - s.orderedAt >= activateAfter) Object.assign(s, { instance_status: 'active', ip: `203.0.113.${s.id % 200}` });
        return reply({ elem: servers.filter((s) => !(flags.hidden && s.orderedAt !== undefined)).map((s) => Object.fromEntries(Object.entries(s).map(([k, val]) => [k, v(val)]))) });
      }
      case 'instances.order': {
        // первый шаг заказа: дата-центры, метки фильтра, тарифы выбранного дата-центра
        const dc = p.get('datacenter') ?? '17';
        const tariff = (id, desc, price, tags, available = 'on') => ({ pricelist: v(id), desc: v(desc), price: v(price), order_available: v(available), filter: { tag: tags.map(v) } });
        const list = dc === '17'
          ? [tariff(7920, 'Blitz Intel| NL-3', '0.31 EUR за день', ['t-intel', 't-cheap', 't-in']), tariff(7864, 'Starter AMD| NL-3 v.3', '0.36 EUR за день', ['t-amd', 't-basic', 't-in'])]
          : [tariff(8235, 'Starter AMD| DE-1 v.3', "<font color='red'><b>-20.03%</b></font> <del>0.36 EUR за день</del><font color='red'> <b>0.29 EUR за день</b></font>", ['t-amd', 't-basic', 't-in']), tariff(8100, 'Blitz Intel| DE-1', '0.45 EUR за день', ['t-intel', 't-cheap', 't-out'])];
        return reply({
          datacenter: v(dc),
          slist: [{ $name: 'datacenter', val: [{ $key: '17', $: 'Netherlands-3 [Cloud]' }, { $key: '19', $: 'Germany-1 [Cloud]' }] }, { $name: 'period', val: [{ $key: '-50', $: 'День' }] }],
          flist: { $name: 'fpricelist', val: [['t-intel', 'cpu:Intel'], ['t-amd', 'cpu:AMD'], ['t-cheap', 'type:Cheap'], ['t-basic', 'type:Basic'], ['t-in', 'soldout:False'], ['t-out', 'soldout:True']].map(([key, value]) => ({ $key: key, $value: value })) },
          list: [{ $name: 'tariflist', elem: list }]
        });
      }
      case 'v2.instances.order.param': return reply(v2(p));
      case 'instances.order.param': {
        // без sok — только форма заказа: образы ОС этого дата-центра
        const form = forms[p.get('pricelist')] ?? forms['*'];
        if (p.get('sok') !== 'ok' && form) return reply(typeof form === 'function' ? form(p) : form);
        if (p.get('sok') !== 'ok') {
          const images = p.get('datacenter') === '19'
            ? [['11111111-2222-4333-8444-555555555555', 'Ubuntu 24.04 x64'], ['66666666-7777-4888-8999-000000000000', 'Debian 12']]
            : [[ubuntu, 'Ubuntu 24.04 x64']];
          return reply({ slist: [ipOptions, renewal, { $name: 'instances_os', val: images.map(([key, name]) => ({ $key: key, $: name })) }] });
        }
        orders.push(Object.fromEntries(p));
        if (p.get('sok') === 'ok') servers.push({ id: String(next++), servername: p.get('servername'), ip: '', instance_status: 'creating', pricelist_id: p.get('pricelist'), datacenter: p.get('datacenter'), orderedAt: polls });
        return reply({ ok: v('ok') });
      }
      case 'instances.delete': {
        if (deleteFails) return reply({ error: { $type: 'access', msg: v('Удаление недоступно') } });
        if (busyWhileCreating && servers.find((s) => s.id === p.get('elid'))?.instance_status === 'creating') return reply({ error: { $type: 'value', msg: v('Услуга не активна') } });
        deleted.push(p.get('elid'));
        servers.splice(servers.findIndex((s) => s.id === p.get('elid')), 1);
        return reply({ ok: v('ok') });
      }
      default:
        return reply({ error: { $type: 'missing', msg: v(`нет функции ${p.get('func')}`) } });
    }
  };
  return { fetch, servers, orders, deleted, flags };
}

const settings = { user: USER, password: PASSWORD, pricelist: '7920', datacenter: '17', os: retired };
const noWait = async () => {};

test('Zomro: настройки диспетчера — тариф, дата-центр и образ по умолчанию', () => {
  const config = loadConfig({ PORTAL_HOST: 'm2pr7x.duckdns.org', ZOMRO_USER: USER, ZOMRO_PASSWORD: PASSWORD });
  assert.deepEqual(config.zomro, { url: 'https://api.zomro.com/', billingOffset: '+02:00', user: USER, password: PASSWORD, pricelist: '7864', datacenter: '17', os: '', buildTimeout: 90 * 60000, sshTimeout: 20 * 60000, balance: { min: 3, remindHours: 12 } });
  const slow = loadConfig({ PORTAL_HOST: 'm2pr7x.duckdns.org', ZOMRO_USER: USER, ZOMRO_PASSWORD: PASSWORD, ZOMRO_BUILD_MIN: '180', ZOMRO_SSH_MIN: '30' }).zomro;
  assert.equal(slow.buildTimeout, 180 * 60000);
  assert.equal(slow.sshTimeout, 30 * 60000);
  assert.throws(() => loadConfig({ PORTAL_HOST: 'a.duckdns.org', ZOMRO_USER: USER, ZOMRO_PASSWORD: 'x', ZOMRO_BUILD_MIN: '5' }), /ZOMRO_BUILD_MIN/);
  assert.equal(loadConfig({ PORTAL_HOST: 'm2pr7x.duckdns.org' }).zomro, null);
  assert.throws(() => loadConfig({ PORTAL_HOST: 'a.duckdns.org', ZOMRO_USER: USER }), (err) => err instanceof ConfigError && /нужны оба/.test(err.message));
  assert.throws(() => loadConfig({ PORTAL_HOST: 'a.duckdns.org', ZOMRO_USER: USER, ZOMRO_PASSWORD: 'x', ZOMRO_OS: 'ubuntu 24.04; rm' }), /ZOMRO_OS/);
  assert.equal(loadConfig({ PORTAL_HOST: 'a.duckdns.org', ZOMRO_USER: USER, ZOMRO_PASSWORD: 'x', ZOMRO_OS: '415' }).zomro.os, '415', 'номер образа — не только UUID');
});

test('Zomro: пароль root и имя сервера', () => {
  for (let i = 0; i < 50; i++) {
    const p = newPassword();
    assert.equal(p.length, 24);
    // требования Zomro: от 12 символов, строчная, заглавная, цифра, спецсимвол
    assert.ok(/[a-z]/.test(p) && /[A-Z]/.test(p) && /[0-9]/.test(p) && /[^A-Za-z0-9]/.test(p), p);
    assert.ok((p.match(/[@#%+=_-]/g) ?? []).length >= 2, `два спецсимвола: ${p}`);
    assert.ok(/^[A-Za-z][A-Za-z0-9@#%+=_-]+$/.test(p), `начинается с буквы, без опасных для оболочки символов: ${p}`);
    assert.ok(strongPassword(p), p);
  }
  assert.ok(!strongPassword('Abcdefgh2345'), 'без спецсимвола — не годится');
  assert.ok(!strongPassword('Ab2#-'), 'короче 12 — не годится');
  assert.notEqual(newPassword(), newPassword());
  assert.equal(serverName(Date.UTC(2026, 10, 13, 1, 0)), 'family-vpn-20261113-0100');
});

test('Zomro: список, баланс, заказ посуточно, ожидание IP, удаление только своих', async () => {
  const z = fakeZomro();
  let clock = Date.UTC(2026, 10, 13, 1, 0);
  const cloud = createCloud({ settings, fetch: z.fetch, now: () => clock, wait: async (ms) => { clock += ms; } });

  assert.deepEqual(await cloud.balance(), { amount: 4.1502, currency: 'EUR' });
  const list = await cloud.servers();
  assert.deepEqual(list.map((s) => [s.id, s.name, s.ours]), [['7232925', 'proxyizi', false], ['7269056', 'vless-2', false]]);

  const ordered = await cloud.order();
  assert.equal(ordered.name, 'family-vpn-20261113-0100');
  const sent = z.orders.at(-1);
  assert.deepEqual(
    { pricelist: sent.pricelist, datacenter: sent.datacenter, period: sent.period, autoprolong: sent.autoprolong, instances_os: sent.instances_os, servername: sent.servername, licence_agreement: sent.licence_agreement, skipbasket: sent.skipbasket, sok: sent.sok },
    { pricelist: '7920', datacenter: '17', period: '-50', autoprolong: '-50', instances_os: ubuntu, servername: 'family-vpn-20261113-0100', licence_agreement: 'on', skipbasket: 'on', sok: 'ok' }
  );
  assert.equal(sent.password, ordered.password, 'пароль root задаётся при заказе');
  assert.equal(sent.addon_7926, '321');
  await assert.rejects(cloud.order({ name: 'proxyizi' }), /должно начинаться с family-vpn-/);

  const server = await cloud.waitFor(ordered.name, { everyMs: 15000 });
  assert.equal(server.status, 'active');
  assert.match(server.ip, /^203\.0\.113\.\d+$/);
  assert.equal(server.ours, true);

  // чужие серверы диспетчер не удаляет; свой — да; прежний рабочий — только если явно разрешён
  await assert.rejects(cloud.remove('7232925'), /не создан диспетчером/);
  assert.deepEqual(z.deleted, []);
  assert.equal(await cloud.remove(server.id), true);
  assert.deepEqual(z.deleted, [server.id]);
  assert.equal(await cloud.remove('7232925', { allow: '7232925' }), true);
  assert.equal(await cloud.remove('999'), false, 'нет сервера — нечего удалять');

  // заказ не прошёл (сервер не появился) — понятная ошибка по таймауту
  await assert.rejects(cloud.waitFor('family-vpn-nope', { timeoutMs: 60000 }), (err) => err.unconfirmed && /не появился в списке за 1 мин/.test(err.message));
});

test('zomro-test: заказ → IP → вход по паролю → удаление; пароль не в аргументах и не в выводе', async () => {
  const z = fakeZomro();
  let clock = Date.UTC(2026, 10, 13, 1, 0);
  const now = () => clock;
  const wait = async (ms) => { clock += ms; };
  const cloud = createCloud({ settings, fetch: z.fetch, now, wait });
  const calls = [];
  const run = async (command, args, options) => {
    calls.push({ command, args, sshpass: options.env.SSHPASS });
    return { code: 0, stdout: Buffer.from('Linux 6.8.0\nUbuntu 24.04 LTS\n'), stderr: '' };
  };
  let tcpTries = 0;
  const lines = [];
  const notes = [];
  const r = await zomroTest({ cloud, run, notify: async (t) => notes.push(t), out: (l) => lines.push(l), now, wait, tcp: async () => ++tcpTries >= 3 });
  assert.equal(r.ok, true, lines.join('\n'));
  const text = lines.join('\n');
  assert.match(text, /Баланс: 4\.1502 EUR\n✓ Заказ отправлен: family-vpn-20261113-0100\. Жду сборку до 90 мин\n✓ Сервер активен: id \d+, IP 203\.0\.113\.\d+[\s\S]*✓ Порт SSH открыт[\s\S]*✓ Вход root по паролю: Linux 6\.8\.0, Ubuntu 24\.04 LTS[\s\S]*✓ Сервер удалён/);
  const ssh = calls.find((c) => c.command === 'sshpass');
  const password = z.orders.at(-1).password;
  assert.equal(ssh.sshpass, password, 'пароль — через SSHPASS');
  assert.ok(!ssh.args.join(' ').includes(password), 'пароля нет в аргументах (виден в ps)');
  assert.ok(!text.includes(password), 'пароля нет в выводе');
  assert.equal(z.servers.some((s) => s.servername.startsWith(PREFIX)), false, 'пробный сервер удалён');
  assert.deepEqual(notes, []);
});

test('zomro-test: сбой входа — сервер всё равно удаляется; удаление не прошло — громкое сообщение', async () => {
  let clock = 0;
  const wait = async (ms) => { clock += ms; };
  const failingRun = async () => ({ code: 5, stdout: Buffer.alloc(0), stderr: 'Permission denied, please try again.' });

  const z = fakeZomro();
  const cloud = createCloud({ settings, fetch: z.fetch, now: () => clock, wait });
  await assert.rejects(zomroTest({ cloud, run: failingRun, notify: async () => {}, out: () => {}, now: () => clock, wait, tcp: async () => true }), /вход root по паролю не удался: Permission denied/);
  assert.equal(z.servers.some((s) => s.servername.startsWith(PREFIX)), false, 'после ошибки сервер удалён');

  const stuck = fakeZomro({ deleteFails: true });
  const notes = [];
  const cloud2 = createCloud({ settings, fetch: stuck.fetch, now: () => clock, wait });
  await assert.rejects(zomroTest({ cloud: cloud2, run: failingRun, notify: async (t) => notes.push(t), out: () => {}, now: () => clock, wait, tcp: async () => true }), /Удаление недоступно/);
  assert.match(notes[0], /⚠️ Пробный сервер family-vpn-\S+ \(id \d+\) не удалился: Zomro: Удаление недоступно\. Удалите его в кабинете Zomro/);

  // мало денег — ничего не заказывается
  const poor = fakeZomro({ balance: '0.10 EUR' });
  const cloud3 = createCloud({ settings, fetch: poor.fetch, now: () => clock, wait });
  await assert.rejects(zomroTest({ cloud: cloud3, run: failingRun, notify: async () => {}, out: () => {}, now: () => clock, wait }), /пополните/);
  assert.equal(poor.orders.length, 0);
});

test('Zomro собирает долго: ждём до предела, пишем о ходе сборки', async () => {
  // активен только через 40 опросов по 15 с — 10 минут
  const z = fakeZomro({ activateAfter: 40 });
  let clock = Date.UTC(2026, 10, 13, 1, 0);
  const cloud = createCloud({ settings: { ...settings, buildTimeout: 60 * 60000 }, fetch: z.fetch, now: () => clock, wait: async (ms) => { clock += ms; } });
  const ordered = await cloud.order();
  const reports = [];
  const server = await cloud.waitFor(ordered.name, { progress: (p) => reports.push(p) });
  assert.equal(server.status, 'active');
  assert.deepEqual(reports.map((r) => r.minutes), [5]);
  assert.equal(reports[0].status, 'creating');

  // предел — из настроек (ZOMRO_BUILD_MIN), а не прежние 20 минут
  const z2 = fakeZomro({ activateAfter: 1e9 });
  const cloud2 = createCloud({ settings: { ...settings, buildTimeout: 60 * 60000 }, fetch: z2.fetch, now: () => clock, wait: async (ms) => { clock += ms; } });
  const started = clock;
  const o2 = await cloud2.order();
  await assert.rejects(cloud2.waitFor(o2.name), /не стал активным за 60 мин/);
  assert.ok(clock - started >= 60 * 60000);
});

test('брошенный заказ: тест не дождался сервера — служба удаляет его, когда он появится', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatcher-orders-'));
  try {
    const z = fakeZomro({ hidden: true });
    let clock = Date.UTC(2026, 10, 13, 1, 0);
    const now = () => clock;
    const wait = async (ms) => { clock += ms; };
    const cloud = createCloud({ settings, fetch: z.fetch, now, wait });
    const orders = createOrders(dir, { now });
    const lines = [];
    const notes = [];
    const notify = async (t) => notes.push(t);
    await assert.rejects(
      zomroTest({ cloud, run: async () => ({ code: 0, stdout: Buffer.alloc(0), stderr: '' }), notify, orders, out: (l) => lines.push(l), now, wait, tcp: async () => true, buildTimeoutMs: 30 * 60000, sshTimeoutMs: 10 * 60000 }),
      /не появился в списке за 30 мин/
    );
    assert.match(lines.join('\n'), /так и не появился в списке\. Если Zomro соберёт его позже, диспетчер удалит его сам/);
    const [entry] = orders.list();
    assert.match(entry.name, /^family-vpn-/);

    // срок ещё не вышел — служба сервер не трогает, даже если он уже появился
    z.flags.hidden = false;
    assert.deepEqual(await orders.sweep({ cloud, notify }), { removed: [], forgotten: [], waiting: [] });
    assert.ok(z.servers.some((s) => s.servername === entry.name));

    // срок вышел — удаляет и сообщает; запись вычёркнута
    clock = entry.until + 1;
    const r = await orders.sweep({ cloud, notify });
    assert.deepEqual(r.removed, [entry.name]);
    assert.equal(z.servers.some((s) => s.servername === entry.name), false);
    assert.match(notes.at(-1), /🧹 Удалил брошенный сервер family-vpn-\S+ \(id \d+/);
    assert.deepEqual(orders.list(), []);

    // заказ так и не выполнился — через сутки после срока запись забывается
    orders.track('family-vpn-20261113-0200', { until: clock - 1 });
    assert.deepEqual((await orders.sweep({ cloud, notify })).forgotten, []);
    clock += 24 * 60 * 60 * 1000;
    assert.deepEqual((await orders.sweep({ cloud, notify })).forgotten, ['family-vpn-20261113-0200']);

    // чужие имена в учёт не попадают
    assert.throws(() => orders.track('proxyizi', { until: 0 }), /Странное имя/);

    // успешный тест сам вычёркивает свой заказ
    const ok = fakeZomro();
    const cloudOk = createCloud({ settings, fetch: ok.fetch, now, wait });
    await zomroTest({ cloud: cloudOk, run: async () => ({ code: 0, stdout: Buffer.from('Linux\n'), stderr: '' }), notify, orders, out: () => {}, now, wait, tcp: async () => true });
    assert.deepEqual(orders.list(), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('отмена и уборка не удаляют одноимённый VPS с другим тарифом, дата-центром или id', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatcher-orders-conflict-'));
  try {
    const orders = createOrders(dir);
    const name = 'family-vpn-double';
    const provider = 'zomro';
    const intended = { id: '101', name, pricelist: '7920', datacenter: '17', ours: true };
    const removed = [];
    let rows = [];
    const cloud = { servers: async () => rows, remove: async (id) => removed.push(id) };
    const sweep = () => orders.sweep({ cloud, notify: async () => {} });
    for (const other of [{ pricelist: '7864' }, { datacenter: '19' }, { id: '102' }]) {
      const duplicate = { ...intended, ...other };
      rows = other.id ? [duplicate, intended] : [duplicate];
      orders.reserve(name, { provider, pricelist: '7920', datacenter: '17', until: Date.now() + 10000 });
      await assert.rejects(orders.abandon({ cloud, provider, name }), /однозначно/);
      assert.deepEqual(orders.queue(), []);
      assert.deepEqual((await sweep()).waiting, [name]);
      orders.done(name);
    }
    orders.track(name, { id: '101', provider, until: Date.now() + 10000 });
    rows = [{ ...intended, id: '102' }];
    assert.equal((await orders.abandon({ cloud, provider, name })).queued, false);
    assert.equal(orders.list()[0].id, '101');
    await sweep();
    assert.deepEqual(removed, []);
    rows.push(intended);
    await sweep();
    assert.deepEqual(removed, ['101']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('сервер не собрался вовремя: Zomro не даёт удалить («Услуга не активна») — дождаться сборки и удалить', async () => {
  // опрос раз в 15 с: 10 мин ожидания — 40 опросов; сервер активен на 45-м — уже после того,
  // как ждать перестали, во время повторов удаления (раз в минуту)
  const z = fakeZomro({ activateAfter: 45, busyWhileCreating: true });
  let clock = Date.UTC(2026, 10, 13, 7, 52);
  const now = () => clock;
  const wait = async (ms) => { clock += ms; };
  const cloud = createCloud({ settings, fetch: z.fetch, now, wait });
  const lines = [];
  const notes = [];
  await assert.rejects(
    zomroTest({ cloud, run: async () => ({ code: 0, stdout: Buffer.alloc(0), stderr: '' }), notify: async (t) => notes.push(t), out: (l) => lines.push(l), now, wait, tcp: async () => true, buildTimeoutMs: 10 * 60000 }),
    /не стал активным за 10 мин/
  );
  const text = lines.join('\n');
  assert.match(text, /✗ Сервер family-vpn-\S+ не стал активным за 10 мин \(состояние: creating\) \(через 10 мин после заказа\)/, 'причина не теряется');
  assert.match(text, /Zomro не даёт удалить сервер \d+, пока он собирается — жду конца сборки/);
  assert.match(text, /✓ Удаление сервера \d+ отправлено/);
  assert.equal(z.servers.some((s) => s.servername.startsWith(PREFIX)), false, 'сервер удалён после сборки');
  assert.deepEqual(notes, []);

  // С учётом заказов сразу передаём его в очередь без второго ожидания сборки.
  const stuck = fakeZomro({ activateAfter: 1e9, busyWhileCreating: true });
  const dir = mkdtempSync(join(tmpdir(), 'dispatcher-orders-'));
  try {
    const cloud2 = createCloud({ settings, fetch: stuck.fetch, now, wait });
    const orders = createOrders(dir, { now });
    const started = clock;
    await assert.rejects(
      zomroTest({ cloud: cloud2, run: async () => ({ code: 0, stdout: Buffer.alloc(0), stderr: '' }), notify: async (t) => notes.push(t), orders, out: () => {}, now, wait, tcp: async () => true, buildTimeoutMs: 10 * 60000 }),
      err => err.queuedTest?.id === '7300000' && /не собрался за 10 мин/.test(err.message)
    );
    assert.equal(clock - started, 10 * 60000);
    assert.match(notes.at(-1), /в очереди на удаление/);
    assert.deepEqual(stuck.deleted, []);
    const [entry] = orders.list();
    assert.equal(entry.purpose, 'manual');
    assert.equal(entry.id, '7300000');
    assert.deepEqual(orders.list(), orders.queue());
    // уборка: пока собирается — молча ждёт; собрался — удаляет
    clock = entry.until + 1;
    const before = notes.length;
    assert.deepEqual((await orders.sweep({ cloud: cloud2, notify: async (t) => notes.push(t) })).removed, []);
    assert.equal(notes.length, before, 'пока собирается — без сообщений');
    stuck.servers.find((s) => s.servername === entry.name).instance_status = 'active';
    assert.deepEqual((await orders.sweep({ cloud: cloud2, notify: async (t) => notes.push(t) })).removed, [`${entry.name} (id ${entry.id})`]);
    assert.deepEqual(stuck.deleted, [entry.id]);
    assert.deepEqual(orders.list(), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('уборка переносит только просроченный тест Zomro с подтверждённым ID и не теряет запись при сбое', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'expired-zomro-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const orders = createOrders(dir);
  const name = 'family-vpn-test-expired';
  const s = { provider: 'zomro', id: '888', name, status: 'building', ours: true };
  const servers = [s];
  const deleted = [];
  const cloud = { servers: async () => servers, remove: async id => deleted.push(id) };
  const sweep = protects => orders.sweep({ cloud, protects, notify: async () => {} });
  orders.track(name, { provider: 'zomro', id: s.id, until: Date.now() - 1 });
  const [entry] = orders.list();
  await sweep(() => true);
  assert.deepEqual(orders.list(), [entry]);
  servers.push({ ...s, id: '777' });
  await sweep();
  assert.deepEqual(orders.list(), [entry]);
  servers.pop();
  // Сбой создания записи очереди не должен снять блокировку старого теста.
  const collision = join(dir, 'orders', 'manual-zomro-888.json');
  mkdirSync(collision);
  assert.throws(() => orders.queueStalledTest(s));
  assert.deepEqual(orders.list(), [entry]);
  rmSync(collision, { recursive: true });
  assert.deepEqual((await sweep()).waiting, [name]);
  assert.deepEqual(orders.list(), orders.queue());
  assert.equal(orders.queue()[0].id, s.id);
  s.name = 'family-vpn-different';
  s.status = 'active';
  await sweep();
  assert.deepEqual(deleted, []);
  s.name = name;
  await sweep();
  assert.deepEqual(deleted, [s.id]);
  assert.equal(orders.queue().length, 1, 'после запроса ждём фактического удаления');
  servers.pop();
  await sweep();
  assert.deepEqual(orders.list(), []);
});

test('уборка просроченного переезда Zomro проверяет ID, уникальность имени и защиту перед переносом', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'expired-migration-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const orders = createOrders(dir, { now: () => 1000 });
  const name = 'family-vpn-20261224-2056';
  const server = { provider: 'zomro', id: '101', name, status: 'building', ours: true };
  const tracking = { provider: server.provider, purpose: 'migration', until: 900 };
  const removed = [];
  const sweep = (rows, extra) => orders.sweep({ notify: async () => {}, ...extra,
    cloud: { servers: async () => rows, remove: async id => removed.push(id) } });
  orders.track(name, tracking);
  await sweep([server, { ...server, id: '102' }]);
  await sweep([server, { ...server, name: 'family-vpn-second' }]);
  await sweep([{ ...server, ours: false }]);
  await sweep([server], { protects: () => true });
  await sweep([server], { canRemove: async () => false });
  assert.deepEqual(orders.queue(), []);
  assert.equal(orders.list()[0].purpose, 'migration');
  orders.enqueue({ provider: 'zomro', name, id: '102' });
  await sweep([server, { ...server, id: '102', name: 'family-vpn-renamed' }]);
  assert.deepEqual(orders.queue().map(e => e.id), ['102']);
  orders.dequeue('zomro', '102');
  // Пока шла проверка, заказ продлили.
  await sweep([server], { canRemove: async () => {
    orders.track(name, { ...tracking, until: 2000 });
    return true;
  } });
  assert.equal(orders.list()[0].until, 2000);
  orders.track(name, { ...tracking, id: server.id, paidUntil: 5000 });
  await sweep([{ ...server, id: '102' }]);
  await sweep([server, { ...server, id: '102' }]);
  assert.deepEqual(orders.queue(), []);
  const collision = join(dir, 'orders', 'manual-zomro-101.json');
  mkdirSync(collision);
  await sweep([server], { log: {} });
  assert.equal(orders.list()[0].purpose, 'migration');
  rmSync(collision, { recursive: true });
  await sweep([server]);
  assert.equal(orders.queue()[0].paidUntil, 5000);
  assert.equal(orders.queue()[0].id, server.id);
  // Обрыв между созданием очереди и снятием исходной записи.
  orders.track(name, tracking);
  await sweep([server]);
  assert.equal(orders.list().length, 1);
  assert.equal(orders.queue()[0].paidUntil, 5000);
  assert.deepEqual(removed, []);
});

test('tariffs: тарифы всех дата-центров с ценой за день и наличием; ничего не заказывает', async () => {
  const z = fakeZomro();
  const cloud = createCloud({ settings, fetch: z.fetch });
  const list = await cloud.tariffs();
  assert.deepEqual(list.map((t) => [t.datacenter, t.datacenterName, t.pricelist, t.name, t.perDay, t.available]), [
    ['17', 'Netherlands-3 [Cloud]', '7920', 'Blitz Intel| NL-3', 0.31, true],
    ['17', 'Netherlands-3 [Cloud]', '7864', 'Starter AMD| NL-3 v.3', 0.36, true],
    ['19', 'Germany-1 [Cloud]', '8235', 'Starter AMD| DE-1 v.3', 0.29, true],
    ['19', 'Germany-1 [Cloud]', '8100', 'Blitz Intel| DE-1', 0.45, false]
  ]);
  // скидка: итоговая цена, прежняя и размер скидки — без HTML
  assert.deepEqual([list[2].price, list[2].was, list[2].discount], ['0.29 EUR за день', 0.36, '-20.03%']);
  assert.deepEqual(parsePrice('0.31 EUR за день'), { text: '0.31 EUR за день', perDay: 0.31, was: null, discount: null });
  assert.deepEqual(parsePrice(''), { text: '', perDay: null, was: null, discount: null });
  assert.deepEqual(list[1].labels, ['cpu:AMD', 'type:Basic', 'soldout:False']);
  assert.equal(z.orders.length, 0, 'заказ не отправлялся');
});

test('смена тарифа: образ ОС — свой у каждого дата-центра; прежний, если есть, иначе Ubuntu 24.04', async () => {
  const z = fakeZomro();
  const cloud = createCloud({ settings, fetch: z.fetch });
  assert.deepEqual(await cloud.pickOs({ pricelist: '7864', datacenter: '17' }), { id: ubuntu, name: 'Ubuntu 24.04 x64' });
  assert.deepEqual(await cloud.pickOs({ pricelist: '8235', datacenter: '19' }), { id: '11111111-2222-4333-8444-555555555555', name: 'Ubuntu 24.04 x64' });
  assert.equal(z.orders.length, 0, 'форма заказа без sok — ничего не заказано');
});

// как живая Zomro 14.11.2026: в форме заказа только дополнения и автопродление, образов нет
const liveForm = { slist: [{ $name: 'addon_8469', val: [{ $key: '1', $: 'IPv6' }, { $key: '2', $: 'IPv4' }, { $key: '3', $: 'без IPv4' }] }, renewal], metadata: { form: { page: [{ field: [{ $name: 'servername' }, { $name: 'password' }, { $name: 'autoprolong' }] }] } } };

test('Zomro 7920: актуальный образ через v2, IPv4, продление и оплата только через v1', async () => {
  const form = { addon_7926: v(321), autoprolong: v(-50), slist: [ipOptions, renewal] };
  const reads = [];
  const z = fakeZomro({ activateAfter: 1, serverOs: retired, v2(p) {
    reads.push(Object.fromEntries(p));
    return { slist: [...catalogue.slist, { $name: 'addon_88', val: [{ $key: '99', $: 'IPv4' }] }] };
  }, forms: {
    7920: (p) => p.has('sv_field') ? { slist: [renewal] } : form,
    7864: liveForm
  } });
  const lines = [];
  const cloud = createCloud({ settings, fetch: z.fetch, trace: (s) => lines.push(s) });
  const order = await cloud.order();
  const [sent] = z.orders;
  assert.equal(sent.func, 'instances.order.param');
  assert.equal(sent.instances_os, ubuntu);
  assert.deepEqual(reads, [{ out: 'json', lang: 'ru', authinfo: sent.authinfo, func: 'v2.instances.order.param', pricelist: '7920', datacenter: '17', order_period: '-50' }]);
  assert.equal(sent.addon_7926, '321');
  assert.equal(sent.autoprolong, '-50');
  assert.equal(sent.period, '-50');
  z.servers.at(-1).cost = '0.31 EUR / День';
  await cloud.waitFor(order.name, { expected: order.expected });
  const log = lines.join(' ');
  assert.match(log, /addon_7926=321.*0\.3051 EUR за день.*0\.31 EUR \/ День/);
  assert.doesNotMatch(log, /отличается/);
  assert.ok(log.includes(`instances_os=${ubuntu} (v2)`));
  for (const secret of [sent.password, sent.authinfo, PASSWORD]) assert.ok(!log.includes(secret));
  await assert.rejects(cloud.order({ name: order.name }), /уже существует/);
  await cloud.order({ name: 'family-vpn-another', pricelist: '7864' });
  assert.equal(z.orders.length, 2);
  assert.equal(z.orders[1].addon_8469, '2');
  assert.equal(z.orders[1].addon_7926, undefined);
  assert.equal(reads.at(-1).pricelist, '7864');
  assert.equal(z.orders[1].instances_os, ubuntu);
});

test('Zomro: нет однозначного публичного образа для этого тарифа и ДЦ — заказ не отправлен', async () => {
  const image = (key, extra) => ({ $key: key, $depend: 'pub', $: 'Ubuntu 24.04', ...extra });
  const form = (...val) => ({ slist: [{ $name: 'instances_os', val }] });
  for (const doc of [{}, form(image(retired)), form(image('1'), image('2')), form(image('1', { $depend: 'private' })),
    form(image('1', { $disabled: 'on' })), form(image('1', { $: 'Ubuntu 24.04 + Panel' })),
    { ...catalogue, datacenter: v(19) }, { ...catalogue, pricelist: v(7864) }]) {
    const z = fakeZomro({ forms: { '*': liveForm }, serverOs: retired, v2: () => doc });
    const cloud = createCloud({ settings, fetch: z.fetch });
    await assert.rejects(cloud.order({}, () => assert.fail('намерение не записываем')), /Ubuntu 24.04|другим/);
    assert.equal(z.orders.length, 0);
  }
});

test('Zomro: при обновлении образа после выбора тарифа повторно читаем каталог перед оплатой', async () => {
  let reads = 0;
  const z = fakeZomro({ forms: { '*': liveForm }, serverOs: retired, v2: () => ++reads === 1 ? catalogue :
    { slist: { $name: 'instances_os', val: { $key: 'next', $: 'Ubuntu 24.04' } } } });
  const cloud = createCloud({ settings, fetch: z.fetch });
  const { id } = await cloud.pickOs(settings);
  assert.equal(id, ubuntu);
  await cloud.order({ os: id });
  assert.equal(z.orders[0].instances_os, 'next');
  assert.equal(reads, 2);
});

test('Zomro: отсутствие IPv4, неоднозначный выбор или отключённое продление блокируют оплату', async () => {
  for (const [slist, error] of [
    [[renewal], /IPv4/],
    [[renewal, { $name: 'addon_123', val: [{ $key: '10', $: 'IPv6 (без IPv4)' }] }], /IPv4/],
    [[renewal, ipOptions, { $name: 'addon_123', val: [{ $key: '33', $: 'IPv4' }] }], /Неоднозначный/],
    [[ipOptions, { $name: 'autoprolong', val: [{ $key: 'null', $: 'Отключено' }] }], /автопродление/]
  ]) {
    const z = fakeZomro({ forms: { '*': { slist } } });
    const cloud = createCloud({ settings, fetch: z.fetch });
    await assert.rejects(cloud.order(), error);
    assert.equal(z.orders.length, 0);
    assert.equal((await cloud.check({ datacenter: '17' })).some((t) => t.can), false);
  }
});

test('Zomro: пустой ответ, корзина или обрыв после заказа — подтверждение по списку без второй оплаты', async () => {
  for (const [reply, warning] of [[{}, /пустой/], [{ 'lineitem.id': v(44) }, /корзины/], [{ other: v(2) }, /нет однозначного/],
    ['broken', /не JSON/], [null, /ECONNRESET/]]) {
    const z = fakeZomro();
    let ms = 0, reserved = false, beforePayment = false;
    const fetch = async (url, opts) => {
      const response = await z.fetch(url, opts);
      if (!opts.body.has('sok')) return response;
      beforePayment = reserved;
      if (!reply) throw Object.assign(new Error(), { code: 'ECONNRESET' });
      return reply === 'broken' ? new Response('<html>') : Response.json({ doc: reply });
    };
    const cloud = createCloud({ settings, fetch, now: () => ms, wait: async (n) => { ms += n; } });
    const order = await cloud.order({}, () => { reserved = true; });
    assert.equal(beforePayment, true);
    assert.match(order.warning, warning);
    const ids = [];
    const server = await cloud.waitFor(order.name, { expected: order.expected, onFound: (s) => ids.push(s.id) });
    assert.deepEqual(ids, [server.id]);
    assert.equal(z.orders.length, 1);
    z.servers.at(-1).datacenter = '19';
    await assert.rejects(cloud.waitFor(order.name, { expected: order.expected }), (err) => err.unconfirmed);
  }
});

test('Zomro: серия EAI_AGAIN во время сборки, последующее восстановление, общий срок и отмена', async () => {
  const z = fakeZomro();
  let ms = 0, failures = 0;
  const delays = [];
  const cloud = createCloud({ settings, now: () => ms, wait: async (n) => { ms += n; delays.push(n); },
    fetch: async (url, opts) => {
      if (failures > 0) { failures--; throw Object.assign(new Error(), { code: 'EAI_AGAIN' }); }
      return z.fetch(url, opts);
    }
  });
  const order = await cloud.order();
  const server = await cloud.waitFor(order.name, { onFound: () => { failures = 4; } });
  assert.equal(server.status, 'active');
  assert.deepEqual(delays, [15000, 1000, 3000, 15000, 1000]);
  assert.equal(z.orders.length, 1);
  const start = ms;
  failures = 100;
  await assert.rejects(cloud.waitFor(order.name, { timeoutMs: 2000 }), (err) => err.unconfirmed && /EAI_AGAIN/.test(err.message));
  assert.equal(ms - start, 2000);
  const stop = ms + 1000;
  await assert.rejects(cloud.waitFor(order.name, { shouldStop: () => { if (ms >= stop) throw new Error('отмена'); } }), /отмена/);
  assert.equal(ms, stop);
});

test('доступность тарифов: форма v1 и догрузка имеют приоритет, сервер с устаревшим образом игнорируется', async () => {
  let calls = 0;
  const z = fakeZomro({
    serverOs: retired,
    v2: () => { calls++; return {}; },
    forms: {
      7920: { slist: [...liveForm.slist, ...catalogue.slist] },
      // нет мест — Zomro отвечает ошибкой
      7864: { error: { $type: 'value', msg: v('Нет свободных ресурсов') } },
      // образов в форме нет, но их догружает sv_field; номера — числа, не UUID
      8235: (p) => (p.get('sv_field') === 'instances_os' ? { slist: [{ $name: 'instances_os', val: [{ $key: 'null', $: '— выберите —' }, { $key: '412', $: 'Debian 12' }, { $key: '415', $: 'Ubuntu 24.04' }] }] } : liveForm),
      '*': liveForm
    }
  });
  const cloud = createCloud({ settings: { ...settings, os: '' }, fetch: z.fetch });
  const list = await cloud.check();
  assert.deepEqual(list.map((t) => [t.pricelist, t.can, t.can ? `${t.os.id} ${t.os.name}` : t.reason]), [
    ['7920', true, `${ubuntu} Ubuntu 24.04`],
    ['7864', false, 'Zomro: Нет свободных ресурсов'],
    ['8235', true, '415 Ubuntu 24.04'],
    ['8100', false, 'распродан']
  ]);
  assert.equal(calls, 0, 'список образов получен через v1');
  assert.equal(z.orders.length, 0, 'ничего не заказано');
});

test('образа нет в обеих версиях API — объяснение и подсказка order-form', async () => {
  const z = fakeZomro({ forms: { '*': liveForm } });
  const cloud = createCloud({ settings, fetch: z.fetch });
  await assert.rejects(cloud.pickOs({ pricelist: '7920', datacenter: '17' }), /нет подтверждённого образа.*order-form 7920 17/);
  const list = await cloud.check({ datacenter: '19' });
  assert.deepEqual(list.map((t) => [t.pricelist, t.can, t.reason]), [['8235', false, 'Тариф 8235, ДЦ 19 — нет подтверждённого образа Ubuntu 24.04. Проверьте order-form 8235 19'], ['8100', false, 'распродан']]);
});

test('available и order-form: по дата-центрам, с причиной; форма — коротко и без секретов', async () => {
  const z = fakeZomro({ serverOs: retired, v2: p => p.get('datacenter') === '17' ? catalogue : {},
    forms: { 7864: { error: { $type: 'value', msg: v('Нет свободных ресурсов') } }, '*': { ...liveForm, password: v('Secret-123'), email: v('me@example.com'), note: v('пишите на me@example.com') } } });
  const dir = mkdtempSync(join(tmpdir(), 'avail-'));
  try {
    const env = { PORTAL_HOST: 'm2pr7x.duckdns.org', DATA_DIR: dir, ZOMRO_USER: USER, ZOMRO_PASSWORD: PASSWORD, ZOMRO_PRICELIST: '7864', ZOMRO_DATACENTER: '17' };
    const lines = [];
    assert.equal(await main(['available'], { env, out: (l) => lines.push(l), deps: { fetch: z.fetch } }), 0);
    let text = lines.join('\n');
    assert.match(text, /Дата-центр 17 — Netherlands-3 \[Cloud\]:\n {2}✓ 7920 +Blitz Intel\| NL-3 +0\.31 EUR за день +Ubuntu 24\.04\n▶ ✗ 7864 +Starter AMD\| NL-3 v\.3 +0\.36 EUR за день +Zomro: Нет свободных ресурсов/);
    assert.match(text, /✗ 8235 +Starter AMD\| DE-1 v\.3 +0\.29 EUR за день +Тариф 8235, ДЦ 19 — нет подтверждённого образа Ubuntu 24\.04. Проверьте order-form 8235 19/);
    assert.match(text, /Можно заказать: 1 из 4\. Дешевле всех: Blitz Intel\| NL-3, Netherlands-3 \[Cloud\] — 0\.31 EUR за день/);
    assert.match(text, /⚠️ Выбранный тариф Starter AMD\| NL-3 v\.3 сейчас заказать нельзя: Zomro: Нет свободных ресурсов/);
    lines.length = 0;
    assert.equal(await main(['available', '17', '--tsv'], { env, out: (l) => lines.push(l), deps: { fetch: z.fetch } }), 0);
    assert.deepEqual(lines.map((l) => l.split('\t').slice(2, 9)), [
      ['7920', 'Blitz Intel| NL-3', '0.31', '0.31 EUR за день', '1', '0', ubuntu],
      ['7864', 'Starter AMD| NL-3 v.3', '0.36', '0.36 EUR за день', '0', '1', '-']
    ]);
    lines.length = 0;
    assert.equal(await main(['order-form', '8235', '19'], { env, out: (l) => lines.push(l), deps: { fetch: z.fetch } }), 0);
    text = lines.join('\n');
    assert.match(text, /addon_8469[\s\S]*autoprolong/);
    assert.match(text, /Поля формы: servername, password, autoprolong/);
    assert.match(text, /То же с sv_field=instances_os/);
    assert.ok(!text.includes('Secret-123') && !text.includes('me@example.com'), 'пароль и почта скрыты');
    assert.match(text, /Ваши серверы в дата-центре 19 и их образы: нет/);
    assert.equal(z.orders.length, 0, 'ничего не заказано');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
