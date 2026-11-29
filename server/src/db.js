import { DatabaseSync } from 'node:sqlite';
import { LIMITS } from './config.js';

// Хранилище портала. Персональных данных нет: участник — это случайный код, устройство —
// платформа из списка и номер. Токены — только хэши, ключи VPN — зашифрованы.
// referrals — кто кого пригласил: приглашённый — HMAC номера чата (как trials), order_id — его первый
// оплаченный заказ (после него приглашение отработало). rewards — скидки пригласившим (shop.js).
// settings — служебные значения (чат админа в Telegram и одноразовый код его подключения).
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS members (
    id INTEGER PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL,
    device_limit INTEGER NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS invites (
    token_hash TEXT PRIMARY KEY,
    member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS invites_member ON invites(member_id);
  CREATE TABLE IF NOT EXISTS access_tokens (
    token_hash TEXT PRIMARY KEY,
    member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS access_tokens_member ON access_tokens(member_id);
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    link_hash TEXT REFERENCES access_tokens(token_hash) ON DELETE CASCADE,
    via TEXT NOT NULL CHECK (via IN ('browser', 'tg')),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    admin_confirmed_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS sessions_member ON sessions(member_id, via);
  CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
  CREATE TABLE IF NOT EXISTS admin_confirmations (
    scope TEXT PRIMARY KEY,
    member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS devices (
    id INTEGER PRIMARY KEY,
    member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    number INTEGER NOT NULL,
    platform TEXT NOT NULL,
    protocol TEXT NOT NULL,
    label TEXT,
    client_id TEXT,
    host TEXT,
    key_enc TEXT,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER,
    UNIQUE (member_id, number)
  );
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,
    type TEXT NOT NULL,
    member_code TEXT,
    details TEXT
  );
  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY,
    member_id INTEGER REFERENCES members(id) ON DELETE SET NULL,
    chat TEXT,
    kind TEXT NOT NULL,
    period TEXT NOT NULL,
    devices INTEGER NOT NULL,
    amount INTEGER NOT NULL,
    status TEXT NOT NULL,
    method TEXT,
    created_at INTEGER NOT NULL,
    paid_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS orders_status ON orders(status);
  CREATE TABLE IF NOT EXISTS refund_operations (
    id TEXT PRIMARY KEY NOT NULL,
    order_id INTEGER NOT NULL REFERENCES orders(id),
    payment_id TEXT NOT NULL,
    provider_id TEXT UNIQUE,
    amount INTEGER NOT NULL CHECK (amount > 0),
    forgive INTEGER NOT NULL CHECK (forgive IN (0, 1)),
    status TEXT NOT NULL CHECK (status IN ('creating', 'pending', 'succeeded', 'canceled', 'review')),
    created_at INTEGER NOT NULL,
    reason TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS active_refund_order ON refund_operations(order_id)
    WHERE status IN ('creating', 'pending', 'review');
  CREATE TABLE IF NOT EXISTS trials (
    chat_hash TEXT PRIMARY KEY,
    at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS referrals (
    chat_hash TEXT PRIMARY KEY,
    referrer_id INTEGER REFERENCES members(id) ON DELETE SET NULL,
    at INTEGER NOT NULL,
    order_id INTEGER
  );
  CREATE TABLE IF NOT EXISTS rewards (
    id INTEGER PRIMARY KEY,
    member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    percent INTEGER NOT NULL,
    friend_order_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    available_at INTEGER NOT NULL,
    notified INTEGER NOT NULL DEFAULT 0,
    revoked_at INTEGER,
    revoked_reason TEXT,
    cut_days INTEGER
  );
  CREATE INDEX IF NOT EXISTS rewards_member ON rewards(member_id);
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS slots (
    id INTEGER PRIMARY KEY,
    member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    device_id INTEGER UNIQUE REFERENCES devices(id) ON DELETE SET NULL,
    until INTEGER NOT NULL,
    reminder_sent INTEGER NOT NULL DEFAULT 0,
    ended INTEGER NOT NULL DEFAULT 0,
    order_id INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS slots_member ON slots(member_id);
  CREATE TABLE IF NOT EXISTS slot_terms (
    id INTEGER PRIMARY KEY,
    slot_id INTEGER NOT NULL REFERENCES slots(id) ON DELETE CASCADE,
    order_id INTEGER REFERENCES orders(id),
    starts_at INTEGER NOT NULL,
    ends_at INTEGER NOT NULL CHECK (ends_at >= starts_at),
    granted_ms INTEGER NOT NULL CHECK (granted_ms >= ends_at - starts_at),
    untracked INTEGER NOT NULL DEFAULT 0,
    UNIQUE (slot_id, order_id)
  );
  CREATE INDEX IF NOT EXISTS slot_terms_order ON slot_terms(order_id) WHERE order_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS vpn_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at INTEGER NOT NULL
  );
`;

// Места покупателя (slots): у каждого оплаченного устройства свой срок. Ключ занимает место;
// отозвали ключ — место с тем же сроком свободно для нового. reminder_sent — какие напоминания
// о конце срока места уже ушли (как было у участника), ended = 1 — конец срока уже обработан
// (ключ на паузе, покупателю сказано), order_id — заказ, которым место куплено (возврат). У семьи и админа мест нет: срока у них нет.
//
// До мест срок был общий: members.paid_until и device_limit. Переход: у каждого покупателя
// столько мест, сколько было устройств по лимиту (или ключей, если их больше), все — с прежним
// сроком, ключи занимают места по номерам. Пауза «конец срока» у участника становится паузой
// ключей: участник активен, его ключи на сервере уже выключены и включатся при продлении места.
function migrateToSlots(db, time) {
  const clients = db.prepare("SELECT * FROM members WHERE role = 'client' AND paid_until IS NOT NULL").all();
  const devicesOf = db.prepare('SELECT id FROM devices WHERE member_id = ? AND revoked_at IS NULL ORDER BY number');
  const insert = db.prepare('INSERT INTO slots (member_id, device_id, until, reminder_sent, ended, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  const unpause = db.prepare("UPDATE members SET status = 'active', pause_reason = NULL WHERE id = ? AND status = 'paused' AND pause_reason = 'expired'");
  for (const member of clients) {
    const devices = devicesOf.all(member.id);
    const count = Math.max(member.device_limit, devices.length);
    const ended = member.paid_until <= time ? 1 : 0;
    for (let k = 0; k < count; k++) insert.run(member.id, devices[k]?.id ?? null, member.paid_until, member.reminder_sent, ended, time);
    unpause.run(member.id);
  }
}

// Колонки, добавленные после первой выкладки: в уже созданную базу их дописывает ALTER TABLE,
// в новой они есть сразу (SCHEMA)
const ADDED_COLUMNS = [
  ['devices', 'label', 'TEXT'],
  // покупатель из бота: его чат Telegram (чтобы доставить ссылку и напоминания) и конец срока
  ['members', 'telegram_chat', 'TEXT'],
  ['members', 'paid_until', 'INTEGER'],
  // какие напоминания о конце срока уже отправлены: 0 — никаких, 3 — «за 3 дня», 1 — «за 1 день»
  ['members', 'reminder_sent', 'INTEGER NOT NULL DEFAULT 0'],
  // платёж ЮKassa по заказу: номер, ссылка на оплату; payment_open = 1, пока ЮKassa может
  // сообщить об оплате (даже если заказ уже отменён у нас — тогда он оживает и выполняется)
  ['orders', 'payment_id', 'TEXT'],
  ['orders', 'payment_url', 'TEXT'],
  ['orders', 'payment_open', 'INTEGER NOT NULL DEFAULT 0'],
  ['orders', 'payment_key', 'TEXT'],
  ['orders', 'payment_request', 'TEXT'],
  ['orders', 'payment_review', 'TEXT'],
  // возвраты по заказу: сколько рублей уже вернули, когда, номер последнего возврата ЮKassa
  ['orders', 'refunded', 'INTEGER NOT NULL DEFAULT 0'],
  ['orders', 'refunded_at', 'INTEGER'],
  ['orders', 'refund_id', 'TEXT'],
  // прежний счётчик попыток, оставлен для совместимости с существующими базами
  ['orders', 'refund_attempt', 'INTEGER NOT NULL DEFAULT 0'],
  // трафик ключа (traffic.js): последнее показание счётчика сервера VPN (приём + передача, байт),
  // за какой период накоплено (30 дней; название — дата начала, ГГГГ-ММ-ДД) и сколько за него
  ['devices', 'traffic_seen', 'INTEGER'],
  ['devices', 'traffic_period', 'TEXT'],
  ['devices', 'traffic_bytes', 'INTEGER NOT NULL DEFAULT 0'],
  // почему участник на паузе: admin — админ (и по умолчанию у старых записей), expired — конец
  // срока, traffic — лимит трафика (тогда traffic_paused — за какой период; с новым включится)
  ['members', 'pause_reason', 'TEXT'],
  ['members', 'traffic_paused', 'TEXT'],
  // свой лимит трафика участника в ГБ за период: NULL — общий из настроек, 0 — без лимита
  ['members', 'traffic_limit_gb', 'REAL'],
  // за какой период уже предупредили о 80% лимита и в каком админ снял лимит (включил вручную)
  ['members', 'traffic_warned', 'TEXT'],
  ['members', 'traffic_exempt', 'TEXT'],
  // откуда вход: NULL — личная ссылка (браузер), tg — мини-приложение Telegram (miniApp.js)
  ['access_tokens', 'via', 'TEXT'],
  ['access_tokens', 'expires_at', 'INTEGER'],
  ['access_tokens', 'shortcut_hash', 'TEXT'],
  // заказ-продление: какие места продлить (номера мест через запятую); NULL — новые места
  ['orders', 'renew', 'TEXT'],
  ['orders', 'term_slots_recorded', 'INTEGER NOT NULL DEFAULT 0'],
  ['orders', 'access_review', 'TEXT'],
  // реферальная программа (shop.js): код ссылки приглашения участника; скидка в заказе — процент,
  // цена без скидки, чья скидка (referrer — пригласившему, invitee — приглашённому) и какая из rewards
  ['members', 'ref_code', 'TEXT'],
  ['orders', 'discount_percent', 'INTEGER NOT NULL DEFAULT 0'],
  ['orders', 'full_amount', 'INTEGER'],
  ['orders', 'discount_kind', 'TEXT'],
  ['orders', 'reward_id', 'INTEGER']
];

function openDatabase(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON;');
  // WAL: команды CLI (docker compose exec portal …) работают с базой параллельно с сервером
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  const hadSlots = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'slots'").get());
  db.exec(SCHEMA);
  for (const [table, column, type] of ADDED_COLUMNS) {
    const exists = db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
    if (!exists) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
  if (!hadSlots) transaction(db, () => migrateToSlots(db, Date.now()));
  db.prepare(`UPDATE access_tokens SET expires_at = ? + CASE
      WHEN via = 'tg' THEN 0
      WHEN member_id IN (SELECT id FROM members WHERE role = 'admin') THEN ?
      ELSE ? END
    WHERE expires_at IS NULL`).run(Date.now(), LIMITS.legacyAdminLinkTtl, LIMITS.personalLinkTtl);
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS access_tokens_shortcut ON access_tokens(shortcut_hash) WHERE shortcut_hash IS NOT NULL');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS members_chat ON members(telegram_chat) WHERE telegram_chat IS NOT NULL');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS members_ref ON members(ref_code) WHERE ref_code IS NOT NULL');
  db.exec('CREATE INDEX IF NOT EXISTS orders_reward ON orders(reward_id) WHERE reward_id IS NOT NULL');
  db.exec('CREATE INDEX IF NOT EXISTS orders_payment ON orders(payment_id) WHERE payment_id IS NOT NULL');
  return db;
}

// Несколько изменений как одно целое: либо все, либо ни одного
function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export { openDatabase, transaction };
