import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { openDatabase } from '../src/db.js';
import { loadConfig, ConfigError, MINUTE, HOUR, DAY } from '../src/config.js';
import { createAmneziaClient } from '../src/amnezia.js';
import { createPortal } from '../src/portal.js';
import { createShop } from '../src/shop.js';
import { createYooKassa } from '../src/yookassa.js';
import { createClientBot } from '../src/client.js';
import { createApp } from '../src/app.js';
import { createBotCommands } from '../src/bot.js';
import { startFakeAmnezia } from './fakeAmnezia.js';
import { plainScreen, plainClient, plainAdmin, plainNotify } from './plain.js';

// Оплата через ЮKassa поверх поддельного API: платёж по заказу, выдача доступа без админа
// по опросу и по HTTP-уведомлению, отказ оплаты, сумма не сходится, ЮKassa недоступна.

const PUBLIC_URL = 'https://m2pr7x.duckdns.org';
const API_KEY = randomBytes(24).toString('hex');
const SHOP_ID = '123456';
const SECRET = `test_${randomBytes(16).toString('base64url')}`;

let fake;
let config;
let amnezia;

before(async () => {
  fake = await startFakeAmnezia({ apiKey: API_KEY });
  config = loadConfig({
    PUBLIC_URL,
    AMNEZIA_API_URL: fake.url,
    AMNEZIA_API_KEY: API_KEY,
    KEY_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    YOOKASSA_SHOP_ID: SHOP_ID,
    YOOKASSA_SECRET_KEY: SECRET
  });
  amnezia = createAmneziaClient({ baseUrl: config.amneziaApiUrl, apiKey: config.amneziaApiKey });
});

after(() => fake.close());

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

// Поддельный API ЮKassa: платежи в payments, запросы в calls
function fakeYooKassa() {
  const state = { down: false, rejectKeys: false, refundStatus: 'succeeded' };
  const refunds = [];
  const payments = new Map();
  const byKey = new Map();
  const calls = [];
  let next = 0;
  const fetch = async (url, init) => {
    const { pathname } = new URL(url);
    calls.push({ method: init.method, pathname, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    if (state.down) throw new TypeError('fetch failed', { cause: { code: 'ETIMEDOUT' } });
    if (state.rejectKeys || init.headers.Authorization !== `Basic ${Buffer.from(`${SHOP_ID}:${SECRET}`).toString('base64')}`) {
      return json(401, { type: 'error', code: 'invalid_credentials', description: 'Authentication error' });
    }
    if (init.method === 'POST' && pathname === '/v3/payments') {
      const key = init.headers['Idempotence-Key'];
      if (byKey.has(key)) return json(200, payments.get(byKey.get(key)));
      const body = JSON.parse(init.body);
      const id = `2f${String(++next).padStart(6, '0')}-000f-5000-8000-1a2b3c4d5e6f`;
      const payment = {
        id,
        status: 'pending',
        paid: false,
        amount: body.amount,
        description: body.description,
        metadata: body.metadata,
        confirmation: { type: 'redirect', confirmation_url: `https://yoomoney.ru/checkout/payments/v2/contract?orderId=${id}` }
      };
      payments.set(id, payment);
      byKey.set(key, id);
      return json(200, state.paymentResponse ? await state.paymentResponse(payment) : payment);
    }
    if (init.method === 'POST' && pathname === '/v3/refunds') {
      const key = init.headers['Idempotence-Key'];
      const known = refunds.find((r) => r.key === key);
      if (known) return json(200, known.refund);
      const body = JSON.parse(init.body);
      const refund = {
        id: `rf${refunds.length + 1}-0000-5000-8000-000000000000`,
        status: state.refundStatus,
        payment_id: body.payment_id,
        amount: body.amount,
        ...(state.refundStatus === 'canceled' ? { cancellation_details: { party: 'yoo_money', reason: 'insufficient_funds' } } : {})
      };
      refunds.push({ key, refund, body });
      return json(200, state.refundResponse ? await state.refundResponse(refund) : refund);
    }
    const refundMatch = /^\/v3\/refunds\/([\w-]+)$/.exec(pathname);
    if (init.method === 'GET' && refundMatch) {
      const known = refunds.find((record) => record.refund.id === refundMatch[1]);
      return known ? json(200, known.refund) : json(404, { type: 'error', description: 'Refund not found' });
    }
    const match = /^\/v3\/payments\/([\w-]+)$/.exec(pathname);
    if (init.method === 'GET' && match) {
      const payment = payments.get(match[1]);
      return payment ? json(200, payment) : json(404, { type: 'error', description: 'Payment not found' });
    }
    return json(404, { type: 'error', description: 'Not found' });
  };
  const set = (id, patch) => Object.assign(payments.get(id), patch);
  return {
    fetch,
    state,
    payments,
    refunds,
    calls,
    succeed: (id) => set(id, { status: 'succeeded', paid: true }),
    cancel: (id, reason = 'expired_on_confirmation') => set(id, { status: 'canceled', paid: false, cancellation_details: { party: 'yoo_money', reason } }),
    set
  };
}

const quiet = { log: () => {}, error: () => {} };

function setup() {
  let clock = Date.UTC(2026, 10, 7, 9, 0, 0);
  const now = () => clock;
  const db = openDatabase(':memory:');
  const yk = fakeYooKassa();
  const notes = [];
  const delivered = [];
  const notify = plainNotify(notes);
  const portal = createPortal({ db, config, amnezia, notify, now });
  const makeShop = (url = 'https://t.me/family_vpn_bot') => createShop({
    db,
    config,
    portal,
    yookassa: createYooKassa({ settings: config.yookassa, fetch: yk.fetch }),
    returnUrl: () => url,
    notify,
    deliver: async (chat, screen) => delivered.push({ chat, ...plainScreen(screen) }),
    now,
    log: quiet
  });
  const shop = makeShop();
  const client = plainClient(createClientBot({ config, shop, now }));
  const admin = plainAdmin(createBotCommands({ portal, config, shop, now }));
  const form = (fields) => new URLSearchParams(fields);
  shop.saveCatalog(form({ count_0: '1', unit_0: 'month', price_0_1: '300', price_0_2: '500' }));
  // с ЮKassa «Как оплатить» не нужно
  shop.saveSettings(form({ trial_enabled: '1', trial_days: '1', trial_devices: '1', seats: '100', pay_info: '' }));
  shop.setOpen(true);
  const tap = (chat, action) => client.action(action, chat);
  const orderOf = async (chat, action = 'order:1m:2:500') => {
    const screen = await tap(chat, action);
    const id = Number(screen.text.match(/Заказ №(\d+)/)?.[1]);
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    return { screen, id, order };
  };
  // заказ и сразу успешная оплата
  const paidOrder = async (chat, action) => {
    const made = await orderOf(chat, action);
    yk.succeed(made.order.payment_id);
    await shop.poll();
    return made;
  };
  return { db, yk, notes, delivered, portal, shop, makeShop, client, admin, tap, orderOf, paidOrder, now, advance: (ms) => { clock += ms; } };
}

test('ЮKassa: настройки — оба ключа или ни одного, формат ключей', () => {
  const base = { PUBLIC_URL, AMNEZIA_API_KEY: API_KEY, KEY_ENCRYPTION_KEY: randomBytes(32).toString('base64') };
  assert.equal(loadConfig(base).yookassa, null);
  assert.deepEqual(loadConfig({ ...base, YOOKASSA_SHOP_ID: '54321', YOOKASSA_SECRET_KEY: 'live_abcdefghijklmnop' }).yookassa, { shopId: '54321', secretKey: 'live_abcdefghijklmnop', test: false });
  assert.throws(() => loadConfig({ ...base, YOOKASSA_SHOP_ID: '54321' }), (err) => err instanceof ConfigError && /нужны оба ключа/.test(err.message));
  assert.throws(() => loadConfig({ ...base, YOOKASSA_SHOP_ID: 'shop', YOOKASSA_SECRET_KEY: 'live_abcdefghijklmnop' }), /только цифры/);
  assert.throws(() => loadConfig({ ...base, YOOKASSA_SHOP_ID: '54321', YOOKASSA_SECRET_KEY: 'abcdefghijklmnop' }), /live_ или test_/);
});

test('ЮKassa: заказ сразу получает платёж и кнопку «Оплатить», оплата — доступ без админа', async () => {
  const { db, yk, notes, delivered, portal, shop, tap, orderOf, advance } = setup();
  assert.equal(shop.status().whyClosed, null, 'с ЮKassa «Как оплатить» не обязательно');

  const { screen, id, order } = await orderOf('500');
  assert.match(screen.text, /Заказ №\d+\n1 месяц, 2 устройства — 500 ₽[\s\S]*бот сам пришлёт ссылку/);
  const pay = screen.buttons.flat().find((b) => b.url);
  assert.equal(pay.text, '💳 Оплатить 500 ₽');
  assert.equal(pay.url, order.payment_url);
  assert.match(pay.url, /^https:\/\/yoomoney\.ru\/checkout\//);

  // запрос к ЮKassa: сумма, списание сразу, возврат в бота, номер заказа, ключ идемпотентности
  const created = yk.calls.find((c) => c.method === 'POST');
  assert.match(order.payment_key, /^[a-f0-9-]{36}$/);
  assert.equal(created.headers['Idempotence-Key'], order.payment_key);
  assert.deepEqual(created.body, {
    amount: { value: '500.00', currency: 'RUB' },
    capture: true,
    confirmation: { type: 'redirect', return_url: 'https://t.me/family_vpn_bot' },
    description: `Доступ на 1 месяц, 2 устройства, заказ №${id}`,
    metadata: { order_id: String(id), operation_id: order.payment_key }
  });
  assert.ok(!notes.some((n) => /\/grant/.test(n)), 'админу не нужно ничего подтверждать');

  // пока платёж не прошёл — ничего
  await shop.poll();
  assert.equal(shop.status().pending.length, 1);
  assert.match((await tap('500', 'keys')).text, new RegExp(`Ждёт оплаты заказ №${id}`));
  assert.ok((await tap('500', 'keys')).buttons.flat().some((b) => b.url === order.payment_url), 'кнопка оплаты и в «Мой доступ»');

  // оплачено: опрос сам выдаёт доступ
  yk.succeed(order.payment_id);
  advance(MINUTE);
  await shop.poll();
  const member = portal.memberByChat('500');
  assert.equal(member.role, 'client');
  assert.equal(member.device_limit, 2);
  assert.match(delivered.at(-1).text, /Оплата получена, спасибо/);
  assert.ok(delivered.at(-1).buttons.flat().some((b) => b.url?.startsWith(`${PUBLIC_URL}/i/`)));
  assert.match(notes.at(-1), new RegExp(`Заказ №${id} оплачен через ЮKassa: ${member.code}, 1 месяц, 2 устройства — 500 ₽`));
  const closed = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
  assert.equal(closed.status, 'paid');
  assert.equal(closed.method, 'yookassa');
  assert.equal(closed.payment_open, 0);
  assert.equal(closed.chat, null);

  // больше этот платёж не проверяется, повторный опрос ничего не делает
  const gets = yk.calls.filter((c) => c.method === 'GET').length;
  await shop.poll();
  assert.equal(yk.calls.filter((c) => c.method === 'GET').length, gets);
  assert.equal(delivered.filter((d) => /Оплата получена/.test(d.text)).length, 1);
  db.close();
});

test('ЮKassa: оплата не прошла, сумма не сходится, ЮKassa недоступна', async () => {
  const { db, yk, notes, delivered, portal, shop, tap, orderOf } = setup();

  // платёж отменён (не оплатили вовремя, отказ банка) — заказ отменяется, покупатель узнаёт
  const a = await orderOf('600');
  yk.cancel(a.order.payment_id);
  await shop.poll();
  assert.equal(db.prepare('SELECT status FROM orders WHERE id = ?').get(a.id).status, 'cancelled');
  assert.match(delivered.at(-1).text, new RegExp(`Оплата заказа №${a.id} не прошла[\\s\\S]*Деньги не списаны`));
  assert.equal(db.prepare('SELECT chat FROM orders WHERE id = ?').get(a.id).chat, null);

  // оплачено не столько — доступ не выдаётся, админ узнаёт
  const b = await orderOf('601');
  yk.set(b.order.payment_id, { status: 'succeeded', paid: true, amount: { value: '5.00', currency: 'RUB' } });
  await shop.poll();
  assert.equal(portal.memberByChat('601'), null);
  assert.match(notes.at(-1), new RegExp(`Заказ №${b.id}: оплачено 5\\.00 RUB вместо 500\\.00 RUB`));

  // Если результат запроса неизвестен, заказ сохраняется и ждёт сверки.
  yk.state.down = true;
  const failed = await tap('602', 'order:1m:2:500');
  assert.match(failed.text, /ЮKassa проверяет состояние платежа/);
  assert.match(notes.at(-1), /ЮKassa не подтвердила создание платежа — ЮKassa недоступна \(ETIMEDOUT\)/);
  assert.equal(shop.pendingOrder('602').payment_open, 1);
  // недоступна при проверке — заказ ждёт следующей проверки
  yk.state.down = false;
  const c = await orderOf('603');
  yk.state.down = true;
  await shop.poll();
  assert.equal(shop.pendingOrder('603').id, c.id);
  yk.state.down = false;

  // неверные ключи — текст без секрета
  yk.state.rejectKeys = true;
  const rejected = await tap('604', 'order:1m:2:500');
  assert.match(rejected.text, /Оплата сейчас недоступна/);
  assert.equal(shop.pendingOrder('604'), null);
  assert.match(notes.at(-1), /не приняла ключи магазина/);
  assert.ok(notes.every((n) => !n.includes(SECRET)), 'секретный ключ не попадает в сообщения');
  db.close();
});

test('ЮKassa: оплачен заказ, который покупатель уже заменил новым, — доступ всё равно выдаётся', async () => {
  const { db, yk, delivered, portal, shop, orderOf } = setup();
  const first = await orderOf('700', 'order:1m:1:300');
  const second = await orderOf('700', 'order:1m:2:500');
  assert.equal(db.prepare('SELECT status FROM orders WHERE id = ?').get(first.id).status, 'cancelled');
  assert.equal(db.prepare('SELECT chat FROM orders WHERE id = ?').get(first.id).chat, '700', 'чат хранится, пока платёж открыт');

  // покупатель всё-таки оплатил первую ссылку
  yk.succeed(first.order.payment_id);
  await shop.poll();
  const member = portal.memberByChat('700');
  assert.equal(member.device_limit, 1, 'выдано то, за что заплатили');
  assert.equal(db.prepare('SELECT status, method FROM orders WHERE id = ?').get(first.id).status, 'paid');
  assert.match(delivered.at(-1).text, /Оплата получена/);
  // второй заказ ждёт своей оплаты — это ещё 2 устройства, со своим сроком
  yk.succeed(second.order.payment_id);
  await shop.poll();
  assert.equal(portal.memberByChat('700').device_limit, 3);
  assert.match(delivered.at(-1).text, /устройства добавлены/);

  // отменённый заказ, чей платёж ЮKassa отменила, закрывается совсем: чата нет, опроса нет
  const third = await orderOf('701');
  await orderOf('701');
  yk.cancel(third.order.payment_id);
  await shop.poll();
  const row = db.prepare('SELECT * FROM orders WHERE id = ?').get(third.id);
  assert.equal(row.payment_open, 0);
  assert.equal(row.chat, null);
  assert.ok(!delivered.some((d) => d.text.includes(`№${third.id} не прошла`)), 'о заменённом заказе покупателю не пишем');
  db.close();
});

test('ЮKassa: старый платёж переходит на сверку и может подтвердиться позднее', async () => {
  const { db, yk, shop, orderOf, advance } = setup();
  const { order } = await orderOf('800');
  const gets = () => yk.calls.filter((c) => c.method === 'GET').length;
  await shop.poll();
  advance(MINUTE);
  await shop.poll();
  assert.equal(gets(), 2);
  advance(HOUR);
  await shop.poll();
  assert.equal(gets(), 3);
  advance(MINUTE);
  await shop.poll();
  assert.equal(gets(), 3, 'через час — не каждую минуту');
  advance(10 * MINUTE);
  await shop.poll();
  assert.equal(gets(), 4);
  // через 3 дня заказ отменяется, но платёж ещё проверяется: вдруг оплатят
  advance(3 * DAY);
  await shop.sweep();
  assert.equal(db.prepare('SELECT status, payment_open FROM orders WHERE id = ?').get(order.id).payment_open, 1);
  advance(5 * DAY);
  await shop.poll();
  const read = () => db.prepare('SELECT status, payment_open, payment_review, chat FROM orders WHERE id = ?').get(order.id);
  assert.deepEqual({ ...read() }, { status: 'review', payment_open: 1, payment_review: 'overdue', chat: '800' });
  assert.equal(shop.seats().reserved, 0);
  yk.succeed(order.payment_id);
  assert.equal(await shop.paymentNotice(order.payment_id), 'paid');
  assert.deepEqual({ ...read() }, { status: 'paid', payment_open: 0, payment_review: null, chat: null });
  db.close();
});

test('ЮKassa: отмена во время оформления скрывает ссылку и сохраняет связь с поздней оплатой', async (t) => {
  const { db, yk, shop, portal, delivered } = setup();
  t.after(() => db.close());
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  yk.state.paymentResponse = async (payment) => {
    started.resolve(payment);
    return reply.promise;
  };

  const placing = shop.createOrder('820', '1m', 1);
  const payment = await started.promise;
  const order = shop.pendingOrder('820');
  assert.equal(order.payment_open, 1);
  assert.equal(order.payment_id, null);
  await assert.rejects(shop.grantOrder(order.id), /ждёт подтверждения ЮKassa/);
  shop.cancelOrder(order.id, { chat: '820' });
  reply.resolve(payment);
  await assert.rejects(placing, /уже отменён/);

  const stored = db.prepare('SELECT payment_id, payment_url, chat FROM orders WHERE id = ?').get(order.id);
  assert.deepEqual({ ...stored }, { payment_id: payment.id, payment_url: null, chat: '820' });
  assert.equal(shop.seats().reserved, 1);
  yk.succeed(payment.id);
  await Promise.all([shop.poll(), shop.paymentNotice(payment.id)]);
  assert.equal(portal.memberByChat('820').device_limit, 1);
  assert.equal(shop.seats().reserved, 0);
  assert.equal(delivered.filter((item) => /Оплата получена/.test(item.text)).length, 1);
});

test('ЮKassa: после потери ответа новый экземпляр магазина повторяет тот же запрос', async (t) => {
  const { db, yk, shop, makeShop, portal } = setup();
  t.after(() => db.close());
  yk.state.paymentResponse = () => { throw new TypeError('response lost'); };
  const { order, paymentUrl } = await shop.createOrder('821', '1m', 1);
  assert.equal(paymentUrl, null);
  assert.equal(yk.payments.size, 1);
  const [payment] = yk.payments.values();
  yk.succeed(payment.id);
  delete payment.confirmation;

  await makeShop('https://t.me/renamed_bot').poll();
  const attempts = yk.calls.filter((call) => call.method === 'POST');
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1]);
  assert.equal(yk.payments.size, 1);
  assert.equal(portal.memberByChat('821').device_limit, 1);
  assert.equal(db.prepare('SELECT status FROM orders WHERE id = ?').get(order.id).status, 'paid');
});

test('ЮKassa: после срока безопасного повтора создание уходит на сверку', async (t) => {
  const { db, yk, shop, makeShop, advance } = setup();
  t.after(() => db.close());
  yk.state.down = true;
  const { order } = await shop.createOrder('822', '1m', 1);
  yk.state.down = false;
  advance(DAY);
  await makeShop().poll();
  const checked = db.prepare('SELECT status, payment_review, payment_key FROM orders WHERE id = ?').get(order.id);
  assert.deepEqual({ ...checked }, { status: 'review', payment_review: 'creation', payment_key: order.payment_key });
  assert.equal(yk.calls.filter((call) => call.method === 'POST').length, 1);
  assert.equal(shop.seats().reserved, 0);
});

test('ЮKassa: второй покупатель не получает последнее место, а поздняя оплата видна на сверке', async (t) => {
  const { db, yk, shop, portal, delivered, advance } = setup();
  t.after(() => db.close());
  shop.saveSettings(new URLSearchParams({ seats: '1', trial_enabled: '1', trial_days: '1', trial_devices: '1' }));
  const [first, second] = await Promise.allSettled([
    shop.createOrder('823', '1m', 1),
    shop.createOrder('824', '1m', 1)
  ]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(second.status, 'rejected');
  assert.match(second.reason.message, /Свободных мест/);
  const { order } = first.value;
  assert.deepEqual(shop.seats(), { total: 1, used: 0, reserved: 1, free: 0 });
  await assert.rejects(shop.startTrial('824'), /Свободных мест/);

  advance(8 * DAY);
  await shop.poll();
  await shop.startTrial('824');
  yk.succeed(order.payment_id);
  assert.equal(await shop.paymentNotice(order.payment_id), 'review');
  assert.equal(portal.memberByChat('823'), null);
  assert.equal(shop.seats().used, 1);
  assert.equal(shop.status().paymentReview[0].payment_review, 'capacity');
  assert.equal(await shop.paymentNotice(order.payment_id), 'ignored');
  assert.equal(delivered.filter((item) => /передан администратору/.test(item.text)).length, 1);
});

test('ЮKassa: HTTP-уведомление — сразу 200, платёж перепроверяется у API', async () => {
  const { db, yk, delivered, portal, shop, orderOf } = setup();
  const server = createServer(createApp({ portal, config, shop }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const notify = (body, headers = {}) =>
    fetch(`http://127.0.0.1:${server.address().port}/yookassa/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body)
    });
  const settle = async () => {
    for (let i = 0; i < 100 && !delivered.length; i++) await new Promise((r) => setTimeout(r, 5));
  };
  try {
    const { id, order } = await orderOf('900');
    // подделка: уведомление «оплачено», а в ЮKassa платёж не оплачен — доступа нет
    const forged = await notify({ type: 'notification', event: 'payment.succeeded', object: { id: order.payment_id, status: 'succeeded', paid: true } });
    assert.equal(forged.status, 200);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(portal.memberByChat('900'), null, 'телу уведомления не верим');

    // мусор и чужие платежи — 200 и ничего
    assert.equal((await notify('не json')).status, 200);
    assert.equal((await notify({ type: 'notification', object: { id: 'unknown-payment' } })).status, 200);
    assert.equal((await notify('x'.repeat(20 * 1024))).status, 413);

    yk.succeed(order.payment_id);
    const res = await notify({ type: 'notification', event: 'payment.succeeded', object: { id: order.payment_id } }, { Origin: 'https://yookassa.ru' });
    assert.equal(res.status, 200, 'без проверки Origin: уведомление приходит не со страницы портала');
    assert.deepEqual(await res.json(), { ok: true });
    await settle();
    assert.equal(portal.memberByChat('900').device_limit, 2);
    assert.match(delivered.at(-1).text, /Оплата получена/);
    assert.equal(db.prepare('SELECT method FROM orders WHERE id = ?').get(id).method, 'yookassa');

    // повтор уведомления — без второго доступа
    await notify({ type: 'notification', event: 'payment.succeeded', object: { id: order.payment_id } });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(delivered.filter((d) => /Оплата получена/.test(d.text)).length, 1);

    // в админке — ЮKassa и адрес для уведомлений
    assert.deepEqual(shop.status().payments, { provider: 'yookassa', test: true, notifyUrl: `${PUBLIC_URL}/yookassa/notify` });
    const admin = portal.activateInvite(portal.createMember({ role: 'admin' }).inviteToken).accessToken;
    const page = await (await fetch(`http://127.0.0.1:${server.address().port}/admin/shop`, { headers: { Cookie: `__Host-sid=${admin}` } })).text();
    assert.match(page, /Оплата: <b>ЮKassa, тестовый магазин<\/b>/);
    assert.match(page, /Тестовый магазин: настоящие деньги не списываются/);
    assert.ok(page.includes(`<b>${PUBLIC_URL}/yookassa/notify</b>`));
    assert.match(page, /с ЮKassa не нужно/);
    assert.match(page, /оплачен через ЮKassa/);
  } finally {
    server.close();
    db.close();
  }
});

test('возврат через ЮKassa: подтверждение в боте, срок уменьшается, ключи на паузу', async () => {
  const { db, yk, delivered, portal, shop, admin, paidOrder, now, advance } = setup();
  const { id, order } = await paidOrder('1500');
  const member = portal.memberByChat('1500');
  const invite = delivered.at(-1).buttons.flat().find((b) => b.url).url.split('/i/')[1];
  portal.activateInvite(invite);
  const device = await portal.addDevice(member.id, { platform: 'ios', protocol: 'amneziawg3' });

  assert.match(await admin.run('/refund', []), /Укажите номер заказа/);
  assert.match(await admin.run('/refund', ['999']), /Оплаченного заказа №999 нет/);
  assert.match(await admin.run('/refund', [String(id), '600']), /Сумма возврата, ₽: целое число от 1 до 500/);
  assert.match(await admin.run('/refund_confirm', []), /Подтверждение устарело/);

  // частичный — срок не трогает
  const ask = await admin.run('/refund', [String(id), '100']);
  assert.match(ask, new RegExp(`Вернуть 100 ₽ по заказу №${id}\\?\n${member.code}, 1 месяц, 2 устройства — 500 ₽[\\s\\S]*Деньги вернёт ЮKassa[\\s\\S]*частичный: срок доступа не меняется[\\s\\S]*/refund_confirm`));
  assert.equal(yk.refunds.length, 0, 'до подтверждения ничего не происходит');
  assert.match(await admin.run('/refund_confirm', []), new RegExp(`Заказ №${id}: возвращено 100 ₽`));
  assert.deepEqual(yk.refunds[0].body, { payment_id: order.payment_id, amount: { value: '100.00', currency: 'RUB' }, description: `Возврат по заказу №${id}` });
  assert.equal(portal.memberByChat('1500').paid_until, member.paid_until);
  assert.match(delivered.at(-1).text, new RegExp(`Вам вернули 100 ₽ по заказу №${id}[\\s\\S]*откуда была оплата`));
  assert.match(await admin.run('/refund_confirm', []), /устарело/, 'подтверждение одноразовое');

  // остаток — полный: места этого заказа заканчиваются сейчас; ключ на паузе
  assert.match(await admin.run('/refund', [String(id)]), /Вернуть 400 ₽[\s\S]*доступ по заказу закончится сразу/);
  assert.match(await admin.run('/refund_confirm', []), /возвращено 400 ₽[\s\S]*Доступ закончен, ключи на паузе/);
  assert.notEqual(yk.refunds[1].key, yk.refunds[0].key);
  assert.equal(db.prepare('SELECT id FROM refund_operations WHERE provider_id = ?').get(yk.refunds[1].refund.id).id, yk.refunds[1].key);
  const after = portal.memberByChat('1500');
  assert.equal(after.status, 'active', 'на паузе ключи, а не участник');
  assert.equal(after.paid_until, now());
  assert.ok(portal.slotsOf(member.id).every((slot) => slot.until === now()));
  assert.equal(fake.state.clients.get(device.client_id).status, 'disabled');
  assert.match(delivered.at(-1).text, /Вам вернули 400 ₽[\s\S]*Доступ по этому заказу закончен/);
  assert.match(await admin.run('/refund', [String(id)]), /уже возвращены полностью/);
  assert.equal(db.prepare('SELECT refunded FROM orders WHERE id = ?').get(id).refunded, 500);

  // подтверждение живёт минуту
  const second = await paidOrder('1501');
  await admin.run('/refund', [String(second.id)]);
  advance(2 * MINUTE);
  assert.match(await admin.run('/refund_confirm', []), /устарело/);
  assert.equal(yk.refunds.length, 2);
  db.close();
});

test('возврат: продление — срок уменьшается на срок заказа; отказ и недоступность ЮKassa; ручная оплата', async () => {
  const { db, yk, portal, shop, admin, paidOrder, now } = setup();
  await paidOrder('1600', 'order:1m:1:300');
  const firstUntil = portal.memberByChat('1600').paid_until;
  const [slot] = portal.slotsOf(portal.memberByChat('1600').id);
  const renew = await paidOrder('1600', `rorder:${slot.id}:1m:300`);
  const until = portal.memberByChat('1600').paid_until;
  assert.ok(until > firstUntil);
  const preview = shop.refundPreview(renew.id);
  assert.equal(preview.newUntil, firstUntil, 'продление отменяется целиком');
  assert.match(await admin.run('/refund', [String(renew.id)]), /после пересчёта срок ключа — до/);
  await shop.refundOrder(renew.id);
  const member = portal.memberByChat('1600');
  assert.notEqual(member.status, 'paused', 'первый месяц ещё оплачен');
  assert.equal(member.paid_until, firstUntil);
  assert.ok(Math.abs(member.paid_until - (until - 31 * DAY)) <= DAY, 'примерно на месяц меньше');

  // ЮKassa отклонила — ничего не учтено
  const other = await paidOrder('1601');
  yk.state.refundStatus = 'canceled';
  await assert.rejects(shop.refundOrder(other.id), /ЮKassa отклонила возврат \(insufficient_funds\)/);
  assert.equal(db.prepare('SELECT refunded FROM orders WHERE id = ?').get(other.id).refunded, 0);
  yk.state.down = true;
  assert.equal((await shop.refundOrder(other.id)).pending, true);
  yk.state.down = false;
  // после отказа — новый ключ идемпотентности, после обрыва связи — тот же
  yk.state.refundStatus = 'pending';
  await shop.poll();
  const keys = yk.calls.filter((c) => c.pathname === '/v3/refunds').map((c) => c.headers['Idempotence-Key']);
  assert.notEqual(keys.at(-2), keys.at(-3));
  assert.equal(keys.at(-1), keys.at(-2));
  assert.match(await admin.run('/refund', [String(other.id)]), /уже проверяется/);
  assert.equal(db.prepare('SELECT refunded FROM orders WHERE id = ?').get(other.id).refunded, 0);
  yk.state.refundStatus = 'succeeded';

  // ручная оплата: API не вызывается, админ возвращает сам
  const plain = createShop({ db, config, portal, notify: () => {}, now, log: quiet });
  plain.saveSettings(new URLSearchParams({ trial_enabled: '1', trial_days: '1', trial_devices: '1', seats: '100', pay_info: 'СБП' }));
  const manual = (await plain.createOrder('1602', '1m', 1)).order.id;
  await plain.grantOrder(manual);
  const calls = yk.refunds.length;
  assert.match(await admin.run('/refund', [String(manual)]), /оплачен вручную: деньги верните покупателю сами/);
  await admin.run('/refund_confirm', []);
  assert.equal(yk.refunds.length, calls);
  assert.equal(db.prepare('SELECT refunded FROM orders WHERE id = ?').get(manual).refunded, 300);
  db.close();
});

test('возврат: два подтверждения одного заказа одновременно резервируют сумму один раз', async (t) => {
  const { db, yk, shop, paidOrder } = setup();
  t.after(() => db.close());
  const { id } = await paidOrder('1603');
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  yk.state.refundResponse = (refund) => {
    started.resolve(refund);
    return reply.promise;
  };
  const first = shop.refundOrder(id, '80');
  const refund = await started.promise;
  await assert.rejects(shop.refundOrder(id, '80'), /уже проверяется/);
  assert.equal(db.prepare('SELECT refunded FROM orders WHERE id = ?').get(id).refunded, 0);
  reply.resolve(refund);
  assert.equal((await first).pending, false);
  assert.equal(yk.refunds.length, 1);
  assert.equal(db.prepare('SELECT refunded FROM orders WHERE id = ?').get(id).refunded, 80);
});

test('возврат: отмена сохраняет срок, успешная сверка меняет учёт и доступ один раз', async (t) => {
  const { db, yk, shop, paidOrder, portal, delivered, now } = setup();
  t.after(() => db.close());
  const { id } = await paidOrder('1604', 'order:1m:1:300');
  const { id: memberId, paid_until: until } = portal.memberByChat('1604');
  const readRefund = () => db.prepare('SELECT refunded FROM orders WHERE id = ?').get(id).refunded;
  const readUntil = () => portal.memberById(memberId).paid_until;
  yk.state.refundStatus = 'pending';
  assert.equal((await shop.refundOrder(id)).pending, true);
  const rejected = yk.refunds.at(-1).refund;
  assert.equal(readRefund(), 0);
  assert.equal(readUntil(), until);
  rejected.status = 'canceled';
  await shop.poll();
  assert.equal(readRefund(), 0);
  assert.equal(readUntil(), until);
  assert.equal(shop.status().refundsInProgress.length, 0);

  const next = await shop.refundOrder(id);
  assert.equal(next.pending, true);
  assert.notEqual(next.refundId, rejected.id);
  assert.equal(await shop.refundNotice(next.refundId), 'pending');
  assert.equal(readRefund(), 0);
  yk.refunds.at(-1).refund.status = 'succeeded';
  await Promise.all([shop.refundNotice(next.refundId), shop.poll()]);
  assert.equal(readRefund(), 300);
  assert.equal(readUntil(), now());
  assert.equal(delivered.filter((item) => /Вам вернули/.test(item.text)).length, 1);
});

test('возврат: потерянный ответ восстанавливается с тем же ключом после перезапуска', async (t) => {
  const { db, yk, shop, makeShop, paidOrder } = setup();
  t.after(() => db.close());
  const { id } = await paidOrder('1605');
  yk.state.refundResponse = () => { throw new TypeError('response lost'); };
  assert.equal((await shop.refundOrder(id, '80')).pending, true);
  await makeShop().poll();
  const attempts = yk.calls.filter((c) => c.pathname === '/v3/refunds');
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1]);
  assert.equal(yk.refunds.length, 1);
  assert.equal(db.prepare('SELECT refunded FROM orders WHERE id = ?').get(id).refunded, 80);
});

test('сроки: подтверждённый возврат первой покупки сохраняет продление и подарок', async (t) => {
  const { db, yk, shop, portal, paidOrder, advance, now } = setup();
  t.after(() => db.close());
  const first = await paidOrder('1650', 'order:1m:1:300');
  const member = portal.memberByChat('1650');
  const [slot] = portal.slotsOf(member.id);
  await paidOrder('1650', `rorder:${slot.id}:1m:300`);
  await shop.gift(member.code, '5');
  const before = portal.memberById(member.id).paid_until;

  advance(8 * DAY);
  yk.state.refundStatus = 'pending';
  const requested = await shop.refundOrder(first.id);
  assert.equal(requested.pending, true);
  assert.equal(portal.memberById(member.id).paid_until, before);
  advance(DAY);
  yk.refunds.at(-1).refund.status = 'succeeded';
  await shop.refundNotice(requested.refundId);
  assert.equal(portal.memberById(member.id).paid_until, now() + before - slot.until);
  assert.ok(portal.slotsOf(member.id)[0].until > now());
});

test('сроки: возврат уже использованной покупки сохраняет первоначальные даты продления', async (t) => {
  const { db, shop, portal, paidOrder, advance, now } = setup();
  t.after(() => db.close());
  const first = await paidOrder('1651', 'order:1m:1:300');
  const member = portal.memberByChat('1651');
  const [slot] = portal.slotsOf(member.id);
  await paidOrder('1651', `rorder:${slot.id}:1m:300`);
  const before = portal.memberById(member.id).paid_until;
  advance(slot.until - now() + DAY);
  const result = await shop.refundOrder(first.id);
  assert.equal(result.newUntil, null);
  assert.equal(portal.memberById(member.id).paid_until, before);
});

test('сроки: заказ на продление владеет сроком места, созданного взамен удалённого', async (t) => {
  const { db, yk, shop, portal, paidOrder, now } = setup();
  t.after(() => db.close());
  const first = await paidOrder('1652', 'order:1m:1:300');
  const member = portal.memberByChat('1652');
  const [slot] = portal.slotsOf(member.id);
  const { order } = await shop.createOrder('1652', '1m', 1, { renew: slot.id });
  db.prepare('DELETE FROM slots WHERE id = ?').run(slot.id);
  const unrelated = await paidOrder('1653', 'order:1m:1:300');
  assert.notEqual(portal.slotsOf(portal.memberByChat('1653').id)[0].id, slot.id);
  yk.succeed(order.payment_id);
  await shop.paymentNotice(order.payment_id);
  const [replacement] = portal.slotsOf(member.id);
  assert.equal(replacement.order_id, order.id);
  assert.notEqual(replacement.id, slot.id);

  assert.equal((await shop.refundOrder(first.id)).termReview, false);
  assert.equal(portal.slotsOf(member.id)[0].until, replacement.until);
  await shop.refundOrder(order.id);
  assert.equal(portal.slotsOf(member.id)[0].until, now());
  assert.equal(portal.slotsOf(portal.memberByChat('1653').id)[0].order_id, unrelated.id);
});

test('сроки: старая история восстанавливается по точным связям, расхождение сохраняет текущий срок', async (t) => {
  const { db, portal, makeShop, paidOrder, now } = setup();
  t.after(() => db.close());
  const first = await paidOrder('1654', 'order:1m:1:300');
  const member = portal.memberByChat('1654');
  const [slot] = portal.slotsOf(member.id);
  await paidOrder('1654', `rorder:${slot.id}:1m:300`);
  const later = portal.memberById(member.id).paid_until;
  const ambiguous = await paidOrder('1655', 'order:1m:1:300');
  const other = portal.memberByChat('1655');
  const otherUntil = other.paid_until + DAY;
  db.exec('DELETE FROM slot_terms; UPDATE orders SET term_slots_recorded = 0');
  db.prepare('UPDATE slots SET until = ? WHERE member_id = ?').run(otherUntil, other.id);
  db.prepare('UPDATE members SET paid_until = ? WHERE id = ?').run(otherUntil, other.id);

  const restarted = makeShop();
  assert.equal(portal.memberById(member.id).paid_until, later);
  assert.equal(portal.memberById(other.id).paid_until, otherUntil);
  await restarted.refundOrder(first.id);
  assert.equal(portal.memberById(member.id).paid_until, now() + later - slot.until);

  const refund = await restarted.refundOrder(ambiguous.id);
  assert.equal(refund.termReview, true);
  assert.equal(portal.memberById(other.id).paid_until, otherUntil);
  assert.deepEqual(restarted.status().accessReview.map((order) => order.id), [ambiguous.id]);
});

test('отчёт о продажах: выручка за вычетом возвратов, тарифы, новые и продления, пробный период, лимит самозанятого', async () => {
  const { db, shop, admin, tap, paidOrder, advance } = setup();
  await tap('1700', 'trial');
  advance(HOUR);
  await paidOrder('1700', 'order:1m:2:500');
  await paidOrder('1701', 'order:1m:1:300');
  await paidOrder('1701', 'order:1m:1:300');
  await tap('1702', 'trial');
  const refunded = await paidOrder('1703', 'order:1m:1:300');
  await shop.refundOrder(refunded.id, '100');

  const r = shop.salesReport(30);
  assert.equal(r.orders, 4);
  assert.equal(r.gross, 1400);
  assert.deepEqual(r.refunds, { count: 1, sum: 100 });
  assert.equal(r.net, 1300);
  assert.equal(r.newClients, 3);
  assert.deepEqual(r.byMethod, { yookassa: 4, manual: 0 });
  assert.deepEqual(r.byTariff, [
    { label: '1 месяц, 1 устройство', count: 3, sum: 800 },
    { label: '1 месяц, 2 устройства', count: 1, sum: 500 }
  ]);
  assert.equal(r.trials, 2);
  assert.equal(r.trialsConverted, 1);
  assert.equal(r.activeClients, 4);
  assert.deepEqual(r.year, { year: 2026, sum: 1300, limit: 2400000, nearLimit: false });

  const text = await admin.run('/sales', []);
  assert.match(text, /📊 Продажи за 30 дн\.\nОплат: 4 на 1 400 ₽, возвратов: 1 на 100 ₽\nИтого: 1 300 ₽\nНовых покупателей: 3, продлений: 1/);
  assert.match(text, /1 месяц, 1 устройство: 3 шт\., 800 ₽/);
  assert.match(text, /Пробный период: 2, из них купили: 1/);
  assert.match(text, /Доход за 2026 год: 1 300 ₽ из 2 400 000 ₽/);
  assert.match(await admin.run('/sales', ['abc']), /Укажите число дней/);
  assert.match(await admin.run('/shop', []), /За 30 дней: 4 оплат на 1 300 ₽/, 'выручка в /shop — тоже за вычетом возвратов');

  // за неделю, которой ещё не было, — пусто; доход с начала года считается по Москве
  advance(40 * DAY);
  assert.equal(shop.salesReport(7).orders, 0);
  assert.equal(shop.salesReport(7).year.sum, 1300);
  // близко к лимиту — предупреждение
  db.prepare("UPDATE orders SET amount = 2200000 WHERE id = (SELECT MAX(id) FROM orders WHERE kind = 'paid')").run();
  assert.match(await admin.run('/sales', []), /⚠️ Доход за 2026 год/);
  db.close();
});

test('админка: отчёт и кнопка «Вернуть деньги» во вкладке «Продажи»', async () => {
  const { db, yk, portal, shop, paidOrder } = setup();
  const server = createServer(createApp({ portal, config, shop }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const cookie = `__Host-sid=${portal.activateInvite(portal.createMember({ role: 'admin' }).inviteToken).accessToken}`;
    const { id } = await paidOrder('1800');
    const page = await (await fetch(`${base}/admin/shop`, { headers: { Cookie: cookie } })).text();
    assert.match(page, /Отчёт за 30 дней[\s\S]*Оплат: <b>1<\/b> на 500 ₽/);
    assert.match(page, /Доход за 2026 год: 500 ₽ из 2 400 000 ₽/);
    assert.ok(page.includes(`action="/admin/orders/${id}/refund"`));
    const post = (body, orderId = id) =>
      fetch(`${base}/admin/orders/${orderId}/refund`, {
        method: 'POST',
        headers: { Cookie: cookie, Origin: PUBLIC_URL, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(body).toString(),
        redirect: 'manual'
      });
    assert.equal((await post({ amount: '9999' })).status, 400);
    const res = await post({ amount: '' });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), '/admin/shop?refunded=1#history');
    assert.equal(yk.refunds.at(-1).body.amount.value, '500.00');
    const after = await (await fetch(`${base}/admin/shop?refunded=1`, { headers: { Cookie: cookie } })).text();
    assert.match(after, /Возврат сделан/);
    assert.match(after, /возвращено 500 ₽/);
    assert.ok(!after.includes(`action="/admin/orders/${id}/refund"`), 'вернуть больше нечего');
    assert.equal((await post({})).status, 409);

    const other = await paidOrder('1801');
    yk.state.refundStatus = 'pending';
    const queued = await post({ amount: '' }, other.id);
    assert.equal(queued.headers.get('location'), '/admin/shop?refund_pending=1#refunds');
    const pending = await (await fetch(`${base}/admin/shop?refund_pending=1`, { headers: { Cookie: cookie } })).text();
    assert.match(pending, /ЮKassa обрабатывает возврат/);
    assert.ok(!pending.includes(`action="/admin/orders/${other.id}/refund"`));
    const refund = yk.refunds.at(-1).refund;
    const notice = await fetch(`${base}/yookassa/notify`, {
      method: 'POST',
      body: JSON.stringify({ type: 'notification', event: 'refund.succeeded', object: { id: refund.id } })
    });
    assert.equal(notice.status, 200);
    assert.ok(yk.calls.some((call) => call.method === 'GET' && call.pathname === `/v3/refunds/${refund.id}`));
    assert.equal(db.prepare('SELECT refunded FROM orders WHERE id = ?').get(other.id).refunded, 0);
  } finally {
    server.close();
    db.close();
  }
});
