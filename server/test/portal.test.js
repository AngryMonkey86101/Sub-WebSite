import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';
import { loadConfig, DAY, MINUTE, LIMITS } from '../src/config.js';
import { createAmneziaClient } from '../src/amnezia.js';
import { createPortal } from '../src/portal.js';
import { createApp } from '../src/app.js';
import { startFakeAmnezia, DEVICE_ENDPOINT } from './fakeAmnezia.js';
import { createTraffic, GB } from '../src/traffic.js';
import { decodeVpnKey, encodeVpnKey } from '../src/vpnKey.js';
import { encryptSecret, newToken, sha256 } from '../src/crypto.js';

// Портал через настоящий HTTP поверх поддельного amnezia-api. Время подменено.

const PUBLIC_URL = 'https://m2pr7x.duckdns.org';
const API_KEY = randomBytes(24).toString('hex');
const DEVICE_IP = DEVICE_ENDPOINT.split(':')[0];

let clock = Date.UTC(2026, 9, 31, 12, 0, 0);
const now = () => clock;
let fake;
let db;
let portal;
let server;
let base;
let notifications;
let traffic;
let config;
let scenario = 0;

before(async () => {
  fake = await startFakeAmnezia({ apiKey: API_KEY });
  config = loadConfig({
    PUBLIC_URL,
    AMNEZIA_API_URL: fake.url,
    AMNEZIA_API_KEY: API_KEY,
    KEY_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    PROTOCOLS: 'amneziawg3,xray'
  });
  db = openDatabase(':memory:');
  notifications = [];
  const amnezia = createAmneziaClient({ baseUrl: config.amneziaApiUrl, apiKey: config.amneziaApiKey });
  portal = createPortal({ db, config, amnezia, notify: (text) => notifications.push(text), now });
  traffic = createTraffic({ db, amnezia, portal, notify: (text) => notifications.push(text), now, log: { error() {} } });
  server = createServer(createApp({ portal, config: { ...config, trustProxy: true }, traffic, now }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.close();
  db.close();
  await fake.close();
});

beforeEach(() => {
  scenario += 1;
  fake.state.host = 'k4tq9v.duckdns.org';
  fake.state.failNext = 0;
});

// Браузер с собственными cookie
function browser(url = base) {
  const jar = {};
  async function request(method, path, fields, origin) {
    const headers = { 'X-Forwarded-For': `192.0.2.${scenario}` };
    const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
    if (cookie) headers.Cookie = cookie;
    let body;
    if (method === 'POST') {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      if (origin) headers.Origin = origin;
      body = new URLSearchParams(fields).toString();
    }
    const res = await fetch(url + path, { method, headers, body, redirect: 'manual' });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const [pair] = setCookie.split(';');
      const index = pair.indexOf('=');
      jar[pair.slice(0, index)] = pair.slice(index + 1);
    }
    return { status: res.status, text: await res.text(), headers: res.headers };
  }
  return {
    jar,
    get: (path) => request('GET', path),
    post: (path, fields = {}, { origin = PUBLIC_URL } = {}) => request('POST', path, fields, origin)
  };
}

const personalLink = (text) => text.match(/https:\/\/m2pr7x\.duckdns\.org\/m\/([A-Za-z0-9_-]{43})/)?.[1];
const inviteLink = (text) => text.match(/https:\/\/m2pr7x\.duckdns\.org\/i\/([A-Za-z0-9_-]{43})/)?.[1];

// Участник, открывший приглашение, в своём браузере
async function joinedMember(options) {
  const { member, inviteToken } = portal.createMember(options);
  const b = browser();
  const res = await b.post(`/i/${inviteToken}`);
  assert.equal(res.status, 200);
  return { member, browser: b, accessToken: personalLink(res.text) };
}

async function addDevice(b, platform = 'ios', protocol = 'amneziawg3') {
  const res = await b.post('/devices', { platform, protocol });
  if (res.status !== 303) return { res };
  return { res, id: Number(res.headers.get('location').split('/').pop()) };
}

test('приглашение: открытие не тратит его, кнопка без Origin портала отклоняется', async () => {
  const { member, inviteToken } = portal.createMember();
  const b = browser();

  for (let i = 0; i < 2; i++) {
    const page = await b.get(`/i/${inviteToken}`);
    assert.equal(page.status, 200);
    assert.match(page.text, new RegExp(member.code));
  }
  assert.equal((await b.post(`/i/${inviteToken}`, {}, { origin: null })).status, 403);
  assert.equal((await b.post(`/i/${inviteToken}`, {}, { origin: 'null' })).status, 403);
  assert.equal((await b.post(`/i/${inviteToken}`, {}, { origin: 'https://evil.example' })).status, 403);
  const crossSite = await fetch(`${base}/i/${inviteToken}`, {
    method: 'POST',
    headers: { 'Sec-Fetch-Site': 'cross-site', Origin: 'https://evil.example' },
    redirect: 'manual'
  });
  assert.equal(crossSite.status, 403);

  const res = await b.post(`/i/${inviteToken}`);
  assert.equal(res.status, 200);
  assert.ok(personalLink(res.text), 'на странице есть личная ссылка');
  const cookie = res.headers.get('set-cookie');
  assert.match(cookie, /^__Host-sid=/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Secure/);

  assert.equal((await b.post(`/i/${inviteToken}`)).status, 410, 'приглашение одноразовое');
  const cabinet = await b.get('/');
  assert.match(cabinet.text, /Мои устройства/);
  assert.ok(notifications.some((n) => n.includes(member.code)));
});

test('личная ссылка открывает кабинет в новом браузере', async () => {
  const { member, accessToken } = await joinedMember();
  const other = browser();
  const res = await other.get(`/m/${accessToken}`);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/');
  assert.match((await other.get('/')).text, new RegExp(`Участник <b>${member.code}</b>`));

  const stranger = browser();
  assert.equal((await stranger.get(`/m/${'A'.repeat(43)}`)).status, 404);
  assert.match((await stranger.get('/')).text, /Доступ только по приглашению/);
});

test('ключи AWG и Xray: имя на сервере — код и номер, в базе ключ зашифрован', async () => {
  const { member, browser: b } = await joinedMember();
  const awg = await addDevice(b, 'ios', 'amneziawg3');
  const xray = await addDevice(b, 'android', 'xray');
  assert.ok(awg.id && xray.id);

  const [awgClient] = fake.byName(`${member.code}-1`);
  const [xrayClient] = fake.byName(`${member.code}-2`);
  assert.equal(awgClient.protocol, 'amneziawg3');
  assert.equal(xrayClient.protocol, 'xray');

  const page = await b.get(`/devices/${awg.id}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /vpn:\/\/[A-Za-z0-9_-]+/);
  assert.equal((page.text.match(/data:image\/png;base64,/g) ?? []).length, 2, 'серия из двух QR-кодов');
  assert.equal(page.headers.get('cache-control'), 'no-store');

  const row = db.prepare('SELECT * FROM devices WHERE id = ?').get(awg.id);
  assert.equal(row.host, 'k4tq9v.duckdns.org');
  assert.equal(row.client_id, awgClient.id);
  assert.match(row.key_enc, /^v1\./);
  assert.ok(!row.key_enc.includes('vpn://'));
  assert.ok(notifications.some((n) => n.includes(`${member.code}-2`) && n.includes('Xray')));
});

test('лимит устройств и отзыв ключа', async () => {
  const { member, browser: b } = await joinedMember({ deviceLimit: 1 });
  const first = await addDevice(b);
  assert.ok(first.id);
  const second = await addDevice(b, 'windows');
  assert.equal(second.res.status, 409);
  assert.match(second.res.text, /Лимит устройств: 1/);

  assert.equal((await b.post(`/devices/${first.id}/revoke`)).status, 303);
  assert.equal(fake.byName(`${member.code}-1`).length, 0, 'ключ удалён с сервера');
  const row = db.prepare('SELECT * FROM devices WHERE id = ?').get(first.id);
  assert.ok(row.revoked_at);
  assert.equal(row.key_enc, null, 'отозванный ключ стёрт');
  assert.equal((await b.get(`/devices/${first.id}`)).status, 404);

  const third = await addDevice(b, 'macos');
  assert.ok(third.id);
  assert.equal(fake.byName(`${member.code}-2`).length, 1, 'номера не повторяются');
});

test('чужое устройство не видно и не отзывается', async () => {
  const alice = await joinedMember();
  const bob = await joinedMember();
  const device = await addDevice(alice.browser);
  assert.equal((await bob.browser.get(`/devices/${device.id}`)).status, 404);
  assert.equal((await bob.browser.post(`/devices/${device.id}/revoke`)).status, 404);
  assert.equal(fake.byName(`${alice.member.code}-1`).length, 1);
});

test('админка: только для админа, без IP-адресов устройств', async () => {
  const admin = await joinedMember({ role: 'admin' });
  const regular = await joinedMember();
  const device = await addDevice(regular.browser);
  const client = fake.state.clients.get(db.prepare('SELECT client_id FROM devices WHERE id = ?').get(device.id).client_id);
  client.online = true;

  assert.equal((await regular.browser.get('/admin')).status, 404);
  const page = await admin.browser.get('/admin');
  assert.equal(page.status, 200);
  assert.match(page.text, new RegExp(regular.member.code));
  assert.match(page.text, /в сети/);
  assert.ok(!page.text.includes(DEVICE_IP), 'IP устройства не показывается');

  const created = await admin.browser.post('/admin/invites', { devices: '2', role: 'member' });
  assert.equal(created.status, 200);
  const token = inviteLink(created.text);
  assert.ok(token);
  assert.equal(portal.peekInvite(token).device_limit, 2);
  assert.equal((await regular.browser.post('/admin/invites', { devices: '2' })).status, 404);
});

test('админ выдаёт ключи из админки: с меткой, без лимита, ключи хранятся у него', async () => {
  const admin = await joinedMember({ role: 'admin', deviceLimit: 1 });
  const ids = [];
  for (const label of ['кухня-планшет', 'М-телефон', '']) {
    const res = await admin.browser.post('/admin/devices', { label, platform: 'android', protocol: 'amneziawg3' });
    assert.equal(res.status, 303);
    ids.push(Number(res.headers.get('location').split('/').pop()));
  }
  assert.equal(fake.byName(`${admin.member.code}-3`).length, 1, 'лимит 1 админу не мешает');

  const device = await admin.browser.get(`/devices/${ids[0]}`);
  assert.match(device.text, /«кухня-планшет»/);
  assert.match(device.text, /vpn:\/\/[A-Za-z0-9_-]+/);
  assert.match(device.text, /Передайте ключ лично/);

  const cabinet = await admin.browser.get('/');
  assert.match(cabinet.text, /«М-телефон»/);
  assert.match(cabinet.text, /Устройств: 3\./);
  assert.match(cabinet.text, /Новое устройство/, 'лимит не исчерпан');
  assert.match((await admin.browser.get('/admin')).text, /«кухня-планшет»/);

  // метка не уходит ни на сервер VPN, ни в Telegram, ни в журнал
  assert.ok(![...fake.state.clients.values()].some((c) => c.name.includes('кухня')));
  assert.ok(!notifications.some((n) => n.includes('кухня')));
  assert.ok(!db.prepare('SELECT details FROM events').all().some((e) => e.details?.includes('кухня')));

  assert.equal((await admin.browser.post(`/devices/${ids[1]}/revoke`)).status, 303);
  assert.equal(fake.byName(`${admin.member.code}-2`).length, 0);

  const tooLong = await admin.browser.post('/admin/devices', { label: 'x'.repeat(41), platform: 'ios', protocol: 'amneziawg3' });
  assert.equal(tooLong.status, 400);
  const regular = await joinedMember();
  assert.equal((await regular.browser.post('/admin/devices', { label: 'x', platform: 'ios', protocol: 'amneziawg3' })).status, 404);
  const own = await regular.browser.post('/devices', { label: 'чужая метка', platform: 'ios', protocol: 'amneziawg3' });
  const ownId = Number(own.headers.get('location').split('/').pop());
  assert.equal(db.prepare('SELECT label FROM devices WHERE id = ?').get(ownId).label, null, 'участник метку не задаёт');
});

test('админка показывает ключи вне портала: из приложения Amnezia, без ключей портала и IP', async () => {
  const admin = await joinedMember({ role: 'admin' });
  const regular = await joinedMember();
  await addDevice(regular.browser);
  const amnezia = createAmneziaClient({ baseUrl: fake.url, apiKey: API_KEY });
  const manual = await amnezia.createClient({ name: 'Ручной ключ', protocol: 'amneziawg3' });
  fake.state.clients.get(manual.id).online = true;

  // ключ, который портал прямо сейчас создаёт: на сервере уже есть, client_id в базе ещё нет
  db.prepare("INSERT INTO devices (member_id, number, platform, protocol, created_at) VALUES (?, 9, 'ios', 'amneziawg3', ?)").run(regular.member.id, clock);
  const creating = await amnezia.createClient({ name: `${regular.member.code}-9`, protocol: 'amneziawg3' });

  try {
    const page = (await admin.browser.get('/admin')).text;
    const section = page.split('<h2>Ключи вне портала</h2>')[1]?.split('<h2>')[0] ?? '';
    assert.match(section, /<b>Ручной ключ<\/b> · AmneziaWG <span class="status">в сети/);
    assert.ok(!section.includes(`${regular.member.code}-`), 'ключи портала, в том числе создаваемый, сюда не попадают');
    assert.ok(!page.includes(DEVICE_IP));

    const portalIds = new Set(db.prepare('SELECT client_id FROM devices WHERE client_id IS NOT NULL AND revoked_at IS NULL').all().map((r) => r.client_id));
    const total = fake.state.clients.size;
    const outside = [...fake.state.clients.values()].filter((c) => !portalIds.has(c.id) && c.id !== creating.id).length;
    assert.match(page, new RegExp(`Всего ключей на сервере: ${total}: через портал — ${total - outside}, вне портала — ${outside}\\.`));

    fake.state.failNext = 500;
    const offline = (await admin.browser.get('/admin')).text;
    assert.match(offline, /Нет связи с amnezia-api/);
    assert.ok(!offline.includes('Ключи вне портала'));
  } finally {
    db.prepare('DELETE FROM devices WHERE member_id = ? AND number = 9').run(regular.member.id);
    await amnezia.deleteClient({ id: creating.id, protocol: 'amneziawg3' });
    await amnezia.deleteClient({ id: manual.id, protocol: 'amneziawg3' });
  }
});

test('ярлык открывает кабинет с отдельной ссылкой и переживает новую сессию браузера', async () => {
  const { browser: b, accessToken } = await joinedMember();
  const token = b.jar['__Host-sid'];
  const cabinet = await b.get('/');
  assert.match(cabinet.text, /<link rel="manifest" href="\/manifest\.webmanifest" crossorigin="use-credentials">/);
  assert.ok(!cabinet.text.includes(token));
  assert.match(cabinet.text, /data-install>Добавить на экран «Домой»<\/button>/);
  assert.match(cabinet.text, /На экран „Домой“/);
  assert.match(cabinet.text, /Добавить на главный экран/);
  assert.match(cabinet.headers.get('content-security-policy'), /manifest-src 'self'/);

  const manifest = await fetch(`${base}/manifest.webmanifest`, { headers: { Cookie: `__Host-sid=${token}` } });
  assert.match(manifest.headers.get('content-type'), /application\/manifest\+json/);
  const data = await manifest.json();
  assert.match(data.start_url, /^\/m\/[A-Za-z0-9_-]{43}$/);
  assert.notEqual(data.start_url, `/m/${token}`);
  assert.notEqual(data.start_url, `/m/${accessToken}`);
  const standalone = browser();
  assert.equal((await standalone.get(data.start_url)).status, 303);
  assert.match((await standalone.get('/')).text, /Мои устройства/);
  assert.equal((await (await fetch(`${base}/manifest.webmanifest?t=${accessToken}`)).json()).start_url, `/m/${accessToken}`);
  assert.equal(data.display, 'standalone');
  assert.equal(data.id, '/');
  assert.deepEqual(data.icons.map((icon) => icon.sizes), ['192x192', '512x512', '512x512']);
  for (const url of ['/manifest.webmanifest', `/manifest.webmanifest?t=${'A'.repeat(43)}`, '/manifest.webmanifest?t=%3Cscript%3E']) {
    assert.equal((await (await fetch(base + url)).json()).start_url, '/', url);
  }
  for (const icon of ['/static/icon-180.png', '/static/icon-192.png', '/static/icon-512.png']) {
    const res = await fetch(base + icon);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.deepEqual([...new Uint8Array(await res.arrayBuffer()).slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  }
  assert.ok(!(await browser().get('/')).text.includes('rel="manifest"'), 'без входа ярлык не предлагается');

  const rotated = await b.post('/link');
  assert.ok(personalLink(rotated.text));
  assert.match(rotated.text, /<link rel="manifest" href="\/manifest\.webmanifest" crossorigin="use-credentials">/);
  assert.equal((await browser().get(data.start_url)).status, 404, 'старый ярлык отозван вместе со ссылкой');
});

test('браузерные сессии истекают на сервере и отзываются при выходе', async () => {
  const { browser: b, accessToken } = await joinedMember();
  const oldCookie = b.jar['__Host-sid'];
  assert.notEqual(oldCookie, accessToken);
  const copied = browser();
  copied.jar['__Host-sid'] = accessToken;
  assert.match((await copied.get('/')).text, /Доступ только по приглашению/);
  assert.equal((await browser().get(`/m/${oldCookie}`)).status, 404);

  clock += LIMITS.browserSessionTtl;
  try {
    assert.match((await b.get('/')).text, /Доступ только по приглашению/);
    await b.get(`/m/${accessToken}`);
    assert.notEqual(b.jar['__Host-sid'], oldCookie);
    const other = browser();
    other.jar['__Host-sid'] = b.jar['__Host-sid'];
    const logout = await b.post('/logout');
    assert.equal(logout.status, 303);
    assert.match(logout.headers.get('set-cookie'), /Max-Age=0/);
    assert.match((await other.get('/')).text, /Доступ только по приглашению/);
  } finally {
    clock -= LIMITS.browserSessionTtl;
  }
});

test('переход старой базы: личная ссылка получает конечный срок, прежние cookie не становятся сессиями', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'portal-sessions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'portal.sqlite');
  const old = openDatabase(path);
  const insertMember = old.prepare("INSERT INTO members (code, role, device_limit, status, created_at) VALUES (?, ?, 1, 'active', 1)");
  const insertLink = old.prepare('INSERT INTO access_tokens (token_hash, member_id, created_at, via) VALUES (?, ?, 1, ?)');
  const member = newToken();
  const admin = newToken();
  const telegram = newToken();
  const memberId = insertMember.run('MEMX', 'member').lastInsertRowid;
  insertLink.run(sha256(member), memberId, null);
  insertLink.run(sha256(admin), insertMember.run('ADMX', 'admin').lastInsertRowid, null);
  insertLink.run(sha256(telegram), memberId, 'tg');
  old.close();
  const migrated = openDatabase(path);
  let at = Date.now();
  const restored = createPortal({ db: migrated, config, amnezia: {}, notify: () => {}, now: () => at });
  try {
    const deadline = migrated.prepare('SELECT expires_at FROM access_tokens WHERE token_hash = ?').get(sha256(admin)).expires_at;
    assert.ok(Math.abs(deadline - at - LIMITS.legacyAdminLinkTtl) < MINUTE);
    assert.equal(restored.memberByToken(member), null);
    assert.equal(restored.memberByToken(telegram), null);
    assert.ok(restored.browserLogin(member).accessToken);
    assert.equal(restored.browserLogin(admin).needsConfirmation, true);
    assert.equal(restored.browserLogin(telegram), null);
    at = deadline;
    assert.equal(restored.browserLogin(admin), null);
    assert.ok(restored.browserLogin(member).accessToken);
  } finally {
    migrated.close();
  }
});

test('вход админа и новые действия требуют свежего одноразового подтверждения', async (t) => {
  const admin = await joinedMember({ role: 'admin' });
  assert.match((await admin.browser.get('/admin')).text, /Админка/);
  const link = `/m/${admin.accessToken}`;
  const sentCodes = [];
  const telegram = {
    adminCodeAvailable: () => true,
    info: () => ({ configured: false }),
    sendAdminCode: async (member, code) => sentCodes.push({ member, code })
  };
  const site = createServer(createApp({ portal, config, telegram, now }));
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  t.after(() => site.close());
  const address = `http://127.0.0.1:${site.address().port}`;
  const pending = browser(address);
  const second = browser(address);
  assert.equal((await pending.get(link)).headers.get('location'), '/admin/confirm');
  const old = pending.jar['__Host-sid'];
  assert.equal((await pending.get('/admin')).headers.get('location'), '/admin/confirm');
  assert.equal((await pending.get('/')).headers.get('location'), '/admin/confirm');
  assert.equal((await pending.post('/admin/invites', { devices: '1' })).headers.get('location'), '/admin/confirm');
  assert.equal((await pending.post('/admin/confirm/send', {}, { origin: null })).status, 403);
  assert.equal(sentCodes.length, 0);
  assert.match((await pending.post('/admin/confirm/send')).text, /Код отправлен/);
  assert.equal(sentCodes[0].member, admin.member.code);
  assert.match(sentCodes[0].code, /^\d{8}$/);
  await second.get(link);
  assert.equal((await second.post('/admin/confirm', { code: sentCodes[0].code })).status, 403);
  const confirmed = await pending.post('/admin/confirm', { code: sentCodes[0].code });
  assert.equal(confirmed.headers.get('location'), '/admin');
  assert.notEqual(pending.jar['__Host-sid'], old);
  assert.equal(portal.memberByToken(old), null);
  assert.equal((await pending.post('/admin/confirm', { code: sentCodes[0].code })).status, 403);
  assert.equal((await pending.post('/admin/invites', { devices: '1' })).status, 200);

  clock += LIMITS.adminFreshTtl;
  try {
    assert.equal((await pending.get('/admin')).status, 200);
    assert.equal((await pending.post('/admin/invites', { devices: '1' })).status, 403);
    const expiring = portal.issueAdminRecoveryCode(admin.member);
    clock += LIMITS.adminCodeTtl;
    try {
      assert.equal((await pending.post('/admin/confirm', { code: expiring })).status, 403);
    } finally {
      clock -= LIMITS.adminCodeTtl;
    }
    const code = portal.issueAdminRecoveryCode(admin.member);
    assert.equal((await pending.post('/admin/confirm', { code })).status, 303);
    assert.equal((await pending.post('/admin/invites', { devices: '1' })).status, 200);
    assert.equal((await second.post('/admin/confirm', { code })).status, 403);
  } finally {
    clock -= LIMITS.adminFreshTtl;
  }
  clock += LIMITS.adminSessionTtl;
  try {
    assert.equal((await pending.get('/admin')).status, 404, 'подтверждение не продлевает исходную сессию');
    assert.equal((await pending.get(link)).headers.get('location'), '/admin/confirm');
  } finally {
    clock -= LIMITS.adminSessionTtl;
  }
});

test('навигация админа: кабинет и админка, «Выйти из админки», «Выдать ещё ключ»', async () => {
  const admin = await joinedMember({ role: 'admin' });
  const regular = await joinedMember();
  const cabinet = (await admin.browser.get('/')).text;
  assert.match(cabinet, /<a href="\/" aria-current="page">Мои устройства<\/a>/);
  assert.match(cabinet, /<a href="\/admin" aria-current="false">Админка<\/a>/);

  const adminPage = (await admin.browser.get('/admin')).text;
  assert.match(adminPage, /<a href="\/admin" aria-current="page">Админка<\/a>/);
  assert.match(adminPage, /<a class="button" href="\/">← Выйти из админки<\/a>/);

  const issued = await admin.browser.post('/admin/devices', { label: 'дача', platform: 'android', protocol: 'amneziawg3' });
  const issuedPage = (await admin.browser.get(issued.headers.get('location'))).text;
  assert.match(issuedPage, /<a href="\/admin#issue">← Админка<\/a>/);
  assert.match(issuedPage, /Выдать ещё ключ/);
  const own = await addDevice(admin.browser);
  assert.ok(!(await admin.browser.get(`/devices/${own.id}`)).text.includes('Выдать ещё ключ'));
  assert.ok(!(await regular.browser.get('/')).text.includes('href="/admin"'), 'у участника ссылки на админку нет');
});

test('пауза, возобновление и удаление участника', async () => {
  const admin = await joinedMember({ role: 'admin' });
  const { member, browser: b } = await joinedMember();
  await addDevice(b);
  await addDevice(b, 'android', 'xray');

  assert.equal((await admin.browser.post(`/admin/members/${member.id}/pause`)).status, 303);
  assert.deepEqual(fake.byName(`${member.code}-1`).map((c) => c.status), ['disabled']);
  assert.deepEqual(fake.byName(`${member.code}-2`).map((c) => c.status), ['disabled']);
  assert.match((await b.get('/')).text, /Доступ приостановлен/);
  assert.equal((await addDevice(b)).res.status, 403);

  assert.equal((await admin.browser.post(`/admin/members/${member.id}/resume`)).status, 303);
  assert.deepEqual(fake.byName(`${member.code}-1`).map((c) => c.status), ['active']);

  assert.equal((await admin.browser.post(`/admin/members/${admin.member.id}/pause`)).status, 400, 'админ не ставит на паузу себя');

  assert.equal((await admin.browser.post(`/admin/members/${member.id}/delete`)).status, 303);
  assert.equal(fake.byName(`${member.code}-1`).length + fake.byName(`${member.code}-2`).length, 0);
  assert.match((await b.get('/')).text, /Доступ только по приглашению/, 'личная ссылка удалённого не работает');
});

test('новая ссылка: от админа и самим участником', async () => {
  const admin = await joinedMember({ role: 'admin' });
  const { member, browser: b, accessToken } = await joinedMember();
  await addDevice(b);

  const relinked = await admin.browser.post(`/admin/members/${member.id}/relink`);
  const token = inviteLink(relinked.text);
  assert.ok(token);
  assert.match((await b.get('/')).text, /Доступ только по приглашению/, 'старая ссылка перестала работать');
  assert.equal(fake.byName(`${member.code}-1`).length, 1, 'ключи на устройствах остаются');

  const again = browser();
  const joined = await again.post(`/i/${token}`);
  const newToken = personalLink(joined.text);
  assert.notEqual(newToken, accessToken);

  const rotated = await again.post('/link');
  const rotatedToken = personalLink(rotated.text);
  assert.ok(rotatedToken && rotatedToken !== newToken);
  assert.equal((await browser().get(`/m/${newToken}`)).status, 404);
  assert.equal((await browser().get(`/m/${rotatedToken}`)).status, 303);
  assert.match((await again.get('/')).text, /Мои устройства/, 'cookie обновилась');
});

test('приглашение действует 3 дня', async () => {
  const { inviteToken } = portal.createMember();
  clock += 3 * DAY + 1;
  try {
    assert.equal((await browser().get(`/i/${inviteToken}`)).status, 410);
    await portal.sweep();
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM invites WHERE expires_at <= ?').get(clock).n, 0);
  } finally {
    clock -= 3 * DAY + 1;
  }
});

test('сбой amnezia-api: ключ не выдан, место не занято, админ получил сообщение', async () => {
  const { member, browser: b } = await joinedMember({ deviceLimit: 1 });
  fake.state.failNext = 500;
  const failed = await addDevice(b);
  assert.equal(failed.res.status, 502);
  assert.match(failed.res.text, /не отвечает/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM devices WHERE member_id = ?').get(member.id).n, 0);
  assert.ok(notifications.some((n) => n.startsWith('⚠️') && n.includes(member.code)));
  assert.ok((await addDevice(b)).id, 'после сбоя лимит не исчерпан');
});

test('уборка удаляет брошенный ключ и с сервера', async () => {
  const { member } = await joinedMember();
  db.prepare("INSERT INTO devices (member_id, number, platform, protocol, created_at) VALUES (?, 7, 'ios', 'amneziawg3', ?)").run(member.id, clock);
  const amnezia = createAmneziaClient({ baseUrl: fake.url, apiKey: API_KEY });
  await amnezia.createClient({ name: `${member.code}-7`, protocol: 'amneziawg3' });

  assert.equal(await portal.sweep(), 0, 'свежую запись не трогает');
  clock += 11 * MINUTE;
  try {
    assert.equal(await portal.sweep(), 1);
    assert.equal(fake.byName(`${member.code}-7`).length, 0);
  } finally {
    clock -= 11 * MINUTE;
  }
});

test('ключ с IP вместо имени DuckDNS: предупреждение админу', async () => {
  const admin = await joinedMember({ role: 'admin' });
  const { browser: b } = await joinedMember();
  fake.state.host = '198.51.100.7';
  const device = await addDevice(b);
  assert.ok(notifications.some((n) => n.includes('198.51.100.7') && n.includes('VPN_HOST')));
  assert.match((await admin.browser.get('/admin')).text, /собраны с IP-адресом \(198\.51\.100\.7\)/);
  await b.post(`/devices/${device.id}/revoke`);
});

test('неизвестная платформа или выключенный протокол — 400', async () => {
  const { browser: b } = await joinedMember();
  assert.equal((await addDevice(b, 'symbian')).res.status, 400);
  assert.equal((await addDevice(b, 'ios', 'amneziawg')).res.status, 400);
});

test('healthz, статика и заголовки безопасности', async () => {
  const health = await fetch(`${base}/healthz`);
  assert.deepEqual(await health.json(), { ok: true });
  const css = await fetch(`${base}/static/style.css`);
  assert.match(css.headers.get('content-type'), /text\/css/);
  const page = await fetch(`${base}/`);
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'/);
  // no-referrer нельзя: с ним браузер шлёт с форм Origin: null (найдено проверкой в Chromium)
  assert.equal(page.headers.get('referrer-policy'), 'same-origin');
  assert.equal((await fetch(`${base}/nope`)).status, 404);
});

test('в базе и уведомлениях нет IP-адресов устройств', () => {
  const dump = JSON.stringify([
    ...db.prepare('SELECT * FROM members').all(),
    ...db.prepare('SELECT * FROM devices').all(),
    ...db.prepare('SELECT * FROM events').all()
  ]);
  assert.ok(!dump.includes(DEVICE_IP));
  assert.ok(!notifications.some((n) => n.includes(DEVICE_IP)));
});

test('возобновление после переезда: amnezia-api забыл адреса — портал возвращает их из сохранённых ключей', async () => {
  const admin = await joinedMember({ role: 'admin' });
  const { member, browser: b } = await joinedMember();
  await addDevice(b);
  await addDevice(b);
  const [one, two] = [1, 2].map((n) => fake.byName(`${member.code}-${n}`)[0]);
  const addresses = [one.allowed, two.allowed];
  assert.equal((await admin.browser.post(`/admin/members/${member.id}/pause`)).status, 303);
  assert.deepEqual([one.allowed, two.allowed], ['0.0.0.0/32', '0.0.0.0/32']);

  // переезд: бэкап загружен, запомненные адреса пропали — «возобновить» в amnezia-api ничего не меняет
  fake.forgetAddresses();
  const imports = fake.state.imports ?? 0;
  notifications.length = 0;
  assert.equal((await admin.browser.post(`/admin/members/${member.id}/resume`)).status, 303);
  const [a, c] = [1, 2].map((n) => fake.byName(`${member.code}-${n}`)[0]);
  assert.deepEqual([a.allowed, c.allowed], addresses, 'адреса — те же, что были у ключей');
  assert.deepEqual([a.status, c.status], ['active', 'active']);
  assert.equal(fake.state.imports, imports + 1, 'одна загрузка awg0.conf');
  assert.deepEqual(fake.state.imported.protocols, ['amneziawg3'], 'Xray не трогается');
  assert.ok(notifications.some((t) => t.startsWith(`🔧 ${member.code}-1, ${member.code}-2: ключи не включились — вернул им адреса`)), notifications.join('\n'));

  // всё совпадает — повторная проверка ничего не пишет
  const again = await portal.repairKeys();
  assert.deepEqual([again.fixed, again.paused, again.failed, again.applied], [[], [], [], false]);
  assert.equal(fake.state.imports, imports + 1);
});

test('проверка ключей: на паузе, а ключ работает — выключить; --dry-run ничего не меняет; ключи поменялись — повторить', async () => {
  const admin = await joinedMember({ role: 'admin' });
  const { member, browser: b } = await joinedMember();
  await addDevice(b);
  assert.equal((await admin.browser.post(`/admin/members/${member.id}/pause`)).status, 303);
  const key = fake.byName(`${member.code}-1`)[0];
  key.allowed = `${key.address}/32`;

  const dry = await portal.repairKeys({ apply: false });
  assert.deepEqual(dry.paused, [{ name: `${member.code}-1` }]);
  assert.equal(dry.applied, false);
  assert.equal(key.allowed, `${key.address}/32`, 'только показать');

  // между проверкой и записью awg0.conf на сервере поменялся (например, выдали ключ) — не затирать
  let calls = 0;
  fake.state.backupHook = () => {
    if (++calls === 2) key.allowed = `${key.address}/32, 10.8.9.9/32`;
  };
  await assert.rejects(portal.repairKeys(), /изменились во время проверки/);
  fake.state.backupHook = null;
  key.allowed = `${key.address}/32`;

  const r = await portal.repairKeys();
  assert.deepEqual(r.paused, [{ name: `${member.code}-1` }]);
  assert.equal(fake.byName(`${member.code}-1`)[0].allowed, '0.0.0.0/32');
});

test('адрес ключа на паузе не отдаётся новому ключу; занятый адрес при возобновлении не отбирается', async () => {
  const admin = await joinedMember({ role: 'admin' });
  const first = await joinedMember();
  const second = await joinedMember();
  await addDevice(first.browser);
  const a = fake.byName(`${first.member.code}-1`)[0];
  const address = a.address;
  assert.equal((await admin.browser.post(`/admin/members/${first.member.id}/pause`)).status, 303);
  assert.equal(a.allowed, '0.0.0.0/32');

  // amnezia-api отдал бы новому ключу адрес ключа на паузе — портал берёт следующий
  await addDevice(second.browser);
  const keys = fake.byName(`${second.member.code}-1`);
  assert.equal(keys.length, 1, 'временный ключ удалён');
  const b = keys[0];
  assert.notEqual(b.address, address);

  // возобновление: адрес вернулся, оба ключа работают
  assert.equal((await admin.browser.post(`/admin/members/${first.member.id}/resume`)).status, 303);
  assert.equal(a.allowed, `${address}/32`);
  assert.equal(b.allowed, `${b.address}/32`);

  // ключ, выданный до исправления: адрес ключа на паузе уже у другого работающего ключа
  assert.equal((await admin.browser.post(`/admin/members/${first.member.id}/pause`)).status, 303);
  b.allowed = `${address}/32`;
  const dry = await portal.repairKeys({ apply: false });
  assert.ok(dry.failed.some((x) => x.name === `${first.member.code}-1` && x.reason.includes(`на паузе, а его адрес ${address} уже у ключа ${second.member.code}-1`)), JSON.stringify(dry.failed));
  notifications.length = 0;
  assert.equal((await admin.browser.post(`/admin/members/${first.member.id}/resume`)).status, 303);
  assert.equal(a.allowed, '0.0.0.0/32', 'не включён — иначе отобрал бы адрес');
  assert.equal(b.allowed, `${address}/32`, 'работающий ключ не тронут');
  assert.ok(notifications.some((t) => t.includes(`${first.member.code}-1 — адрес ${address} уже у ключа ${second.member.code}-1`)), notifications.join('\n'));

  // оба работают с одним адресом — проверка ключей говорит об этом
  a.allowed = `${address}/32`;
  const both = await portal.repairKeys({ apply: false });
  assert.ok(both.failed.some((x) => x.reason.includes(`одновременно у ключа ${second.member.code}-1`)), JSON.stringify(both.failed));
  b.allowed = `${b.address}/32`;
});

test('админка: ключи участника — в выпадающем списке, трафик за 30 дней; общий и свой лимит трафика', async () => {
  const admin = await joinedMember({ role: 'admin' });
  const { member, browser: b } = await joinedMember();
  await addDevice(b);
  const key = fake.byName(`${member.code}-1`)[0];
  key.traffic = { received: 0, sent: 0 };
  await traffic.tick();
  key.traffic = { received: GB, sent: GB / 2 };
  await traffic.tick();

  let pageText = (await admin.browser.get('/admin')).text;
  assert.match(pageText, new RegExp(`<b>${member.code}</b>[\\s\\S]*?трафик с \\d\\d\\.\\d\\d: 1,5 ГБ[\\s\\S]*?<details class="keys">\\s*<summary>Ключи \\(1\\)</summary>[\\s\\S]*?за 30 дней 1,5 ГБ`));
  assert.match(pageText, /Выключить всех[\s\S]*Включить всех/);
  assert.match(pageText, /<h2 id="traffic">Трафик<\/h2>[\s\S]*Текущий период: <b>\d\d\.\d\d — \d\d\.\d\d<\/b>, новый — \d\d\.\d\d в 00:00 МСК[\s\S]*Лимит: без лимита/);

  assert.equal((await admin.browser.post('/admin/traffic', { limit_gb: '2,5' })).status, 303);
  assert.equal(traffic.settings().limitGb, 2.5);
  assert.equal((await admin.browser.post('/admin/traffic', { limit_gb: '-3' })).status, 400);
  pageText = (await admin.browser.get('/admin')).text;
  assert.match(pageText, /Лимит: <b>2,5 ГБ<\/b> за 30 дней на участника/);
  assert.match(pageText, new RegExp(`${member.code}</b>[\\s\\S]*?трафик с \\d\\d\\.\\d\\d: 1,5 ГБ из 2,5 ГБ`));

  // свой лимит участника; пусто — снова общий
  assert.equal((await admin.browser.post(`/admin/members/${member.id}/traffic`, { limit_gb: '0' })).status, 303);
  assert.equal(portal.memberById(member.id).traffic_limit_gb, 0);
  assert.equal(traffic.usageOf(portal.memberById(member.id)).limit, null, '0 — без лимита');
  assert.equal((await admin.browser.post(`/admin/members/${member.id}/traffic`, { limit_gb: '' })).status, 303);
  assert.equal(portal.memberById(member.id).traffic_limit_gb, null);
  assert.match((await b.get('/')).text, /Трафик с \d\d\.\d\d: 1,5 ГБ из 2,5 ГБ/, 'участник видит свой трафик');

  // лимит исчерпан — пауза; в кабинете — почему; админ включает — до конца месяца без лимита
  key.traffic = { received: 2 * GB, sent: GB };
  assert.deepEqual((await traffic.tick()).paused, [member.code]);
  assert.equal(key.status, 'disabled');
  assert.match((await b.get('/')).text, /Трафик за 30 дней исчерпан — ключи не работают до \d\d\.\d\d/);
  pageText = (await admin.browser.get('/admin')).text;
  assert.match(pageText, /на паузе: исчерпан лимит трафика, включится \d\d\.\d\d/);
  assert.equal((await admin.browser.post(`/admin/members/${member.id}/resume`)).status, 303);
  assert.equal(key.status, 'active');
  assert.equal(portal.memberById(member.id).traffic_exempt, traffic.current().id);
  key.traffic = { received: 5 * GB, sent: GB };
  assert.deepEqual((await traffic.tick()).paused, [], 'до конца периода лимит не действует');
  traffic.saveSettings(new URLSearchParams({ limit_gb: '0' }));
});

test('«Выключить всех» и «Включить всех»: админов не трогают; включаются только выключенные админом', async () => {
  const admin = await joinedMember({ role: 'admin' });
  const one = await joinedMember();
  const two = await joinedMember();
  await addDevice(one.browser);
  await addDevice(two.browser);
  const buyer = await joinedMember();
  await addDevice(buyer.browser);
  db.prepare("UPDATE members SET role = 'client', paid_until = ? WHERE id = ?").run(clock + DAY, buyer.member.id);
  await addDevice(admin.browser);

  notifications.length = 0;
  let res = await admin.browser.post('/admin/members/all/pause');
  assert.equal(res.status, 303);
  assert.match(res.headers.get('location'), /^\/admin\?bulk=pause&done=\d+&skipped=0&failed=0#members$/);
  for (const m of [one, two, buyer]) assert.equal(portal.memberById(m.member.id).status, 'paused');
  assert.equal(portal.memberById(admin.member.id).status, 'active', 'админа не выключает');
  assert.equal(fake.byName(`${one.member.code}-1`)[0].status, 'disabled');
  assert.equal(fake.byName(`${admin.member.code}-1`)[0].status, 'active');
  assert.ok(notifications.some((t) => t.startsWith('⏸ Выключены все участники:')), notifications.join('\n'));
  assert.match((await admin.browser.get(res.headers.get('location'))).text, /Выключено участников: \d+/);

  // у покупателя тем временем кончился срок, у второго — лимит трафика
  db.prepare("UPDATE members SET paid_until = ?, pause_reason = 'expired' WHERE id = ?").run(clock - DAY, buyer.member.id);
  db.prepare("UPDATE members SET pause_reason = 'traffic', traffic_paused = ? WHERE id = ?").run(traffic.current().id, two.member.id);
  notifications.length = 0;
  res = await admin.browser.post('/admin/members/all/resume');
  assert.equal(res.status, 303);
  assert.equal(portal.memberById(one.member.id).status, 'active');
  assert.equal(fake.byName(`${one.member.code}-1`)[0].status, 'active');
  assert.equal(portal.memberById(two.member.id).status, 'paused', 'лимит трафика — не включается');
  assert.equal(portal.memberById(buyer.member.id).status, 'paused', 'срок закончился — не включается');
  const summary = notifications.find((t) => t.startsWith('▶️ Включены все участники:'));
  assert.match(summary, new RegExp(`Не включены: .*${two.member.code} \\(лимит трафика\\).*${buyer.member.code} \\(срок закончился\\)|Не включены: .*${buyer.member.code} \\(срок закончился\\).*${two.member.code} \\(лимит трафика\\)`));
  assert.ok(!notifications.some((t) => t.startsWith(`▶️ ${one.member.code}:`)), 'по одному сообщению на участника — нет, только итог');
});

test('ключ называется Nomad VPN: новый — сразу, выданный раньше — при показе', async () => {
  const { member, browser: b } = await joinedMember();
  const { id } = await addDevice(b);
  const device = portal.deviceOf(member.id, id);
  assert.equal(decodeVpnKey(portal.deviceKey(device)).description, 'Nomad VPN');
  const page = (await b.get(`/devices/${id}`)).text;
  const shown = page.match(/vpn:\/\/[A-Za-z0-9_-]+/)[0];
  assert.equal(decodeVpnKey(shown).description, 'Nomad VPN', 'на странице устройства — тот же ключ с названием');

  // ключ, выданный до переименования (amnezia-api назвал его family)
  const old = encodeVpnKey({ ...decodeVpnKey(portal.deviceKey(device)), description: 'family' });
  db.prepare('UPDATE devices SET key_enc = ? WHERE id = ?').run(encryptSecret(config.keyEncryptionKey, old, `device:${id}`), id);
  assert.equal(decodeVpnKey(portal.deviceKey(portal.deviceOf(member.id, id))).description, 'Nomad VPN');
});

test('страница ключа: ссылки на приложение для своей системы; iPhone — и DefaultVPN для российского Apple ID', async () => {
  const { browser: b } = await joinedMember();
  const ios = await addDevice(b, 'ios');
  const android = await addDevice(b, 'android');
  const iosPage = (await b.get(`/devices/${ios.id}`)).text;
  assert.match(iosPage, /<a href="https:\/\/apps\.apple\.com\/app\/amneziavpn\/id1600529900"[^>]*>AmneziaVPN — App Store<\/a> · <a href="https:\/\/apps\.apple\.com\/app\/defaultvpn\/id6744725017"[^>]*>Российский Apple ID — DefaultVPN<\/a>/);
  const androidPage = (await b.get(`/devices/${android.id}`)).text;
  assert.ok(!androidPage.includes('DefaultVPN'));
  assert.match(androidPage, /play\.google\.com\/store\/apps\/details\?id=org\.amnezia\.vpn[\s\S]*APK для Android — GitHub/);
});
