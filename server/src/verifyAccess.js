import { wgAllowed } from './amnezia.js';
import { decryptSecret } from './crypto.js';
import { clientOfKey } from './vpnKey.js';

// Перед запуском портала. Источник истины — финальный снимок, а не список
// клиентов на этапе --prepare. В исключения и журнал не попадают ключи и адреса.
function livePeers(text) {
  const peers = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [key, ...ips] = line.trim().split(/[\s,]+/);
    if (peers.has(key) || !ips.length) throw new Error('Не удалось разобрать список ключей AmneziaWG');
    // У нескольких отключённых ключей один адрес 0.0.0.0/32. В ядре он
    // остаётся у одного, остальные выводятся как (none).
    peers.set(key, ips.length === 1 && ips[0] === '(none)' ? [] : ips);
  }
  return peers;
}

const paused = (ips) => !ips.length || (ips.length === 1 && ips[0] === '0.0.0.0/32');

async function verifyAccess({ db, config, amnezia, input, drill = false, now = Date.now() }) {
  let data;
  try { data = JSON.parse(input); } catch { /* Не печатать фрагменты конфигурации из SyntaxError. */ }
  if (!data?.wgConfig || typeof data.wgConfig !== 'string' || typeof data.allowedIps !== 'string') {
    throw new Error('Нет данных для сверки ключей AmneziaWG');
  }
  const expected = wgAllowed(data.wgConfig);
  const actual = livePeers(data.allowedIps);
  const sections = data.wgConfig.match(/^[ \t]*\[Peer\][ \t]*$/gm)?.length ?? 0;
  if (sections !== expected.size) throw new Error('В бэкапе есть повторяющиеся или неполные записи AmneziaWG');
  let missing = 0, changed = 0;
  for (const [key, ips] of expected) {
    const found = actual.get(key);
    if (!found) missing++;
    else if (paused(ips) ? !paused(found) : ips.length !== found.length || ips.some(ip => !found.includes(ip))) changed++;
  }
  const extra = actual.size - (expected.size - missing);
  if (missing || extra || changed) {
    throw new Error(`Сверка ключей AmneziaWG не прошла. Отсутствует ${missing}, лишних ${extra}, изменились адреса или пауза у ${changed}`);
  }

  if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('В базе портала нарушены связи между записями');
  const devices = db.prepare(`SELECT d.id, d.protocol, d.client_id, d.key_enc, m.status, m.role, s.until
    FROM devices d LEFT JOIN members m ON m.id = d.member_id
    LEFT JOIN slots s ON s.device_id = d.id AND s.member_id = d.member_id
    WHERE d.revoked_at IS NULL`).all();
  const seen = new Set();
  let others;
  for (const device of devices) {
    const id = device.client_id;
    if (!id || !device.key_enc) throw new Error('В базе осталась незавершённая выдача ключа');
    if (!device.status || (device.role === 'client' && device.until == null)) {
      throw new Error('В базе устройство потеряло связь с владельцем или оплаченным местом');
    }
    const identity = `${device.protocol}:${id}`;
    if (seen.has(identity)) throw new Error('В базе один ключ назначен нескольким устройствам');
    seen.add(identity);
    let key;
    try { key = decryptSecret(config.keyEncryptionKey, device.key_enc, `device:${device.id}`); }
    catch { throw new Error('Не удалось расшифровать ключ устройства в перенесённой базе'); }
    if (!key) throw new Error('В перенесённой базе пустой ключ устройства');
    if (device.protocol !== 'amneziawg3') {
      others ??= new Set((await amnezia.listClients()).flatMap(c => c.peers.map(p => `${p.protocol}:${p.id}`)));
      if (!others.has(identity)) throw new Error('На новом сервере отсутствует ключ другого протокола из базы портала');
      continue;
    }
    const ips = actual.get(id);
    if (!ips) throw new Error('Ключ устройства из базы портала отсутствует в AmneziaWG');
    const active = device.status === 'active' && (device.until == null || device.until > now);
    if (active && paused(ips)) throw new Error('В AmneziaWG на паузе ключ с действующим доступом');
    let client;
    try { client = clientOfKey(key); } catch { /* Старые форматы могут не содержать last_config. */ }
    if (client?.publicKey && client.publicKey !== id) throw new Error('Сохранённый ключ не соответствует устройству');
    if (active && client?.address && !ips.includes(`${client.address}/32`)) {
      throw new Error('Адрес ключа действующего устройства не совпадает с AmneziaWG');
    }
  }
  // Оплата даёт место, ключ пользователь может выпустить значительно позже.
  const slots = db.prepare('SELECT COUNT(*) AS n FROM slots WHERE until > ?').get(now).n;
  const pending = db.prepare('SELECT payment_id, chat FROM orders WHERE payment_open = 1').all();
  if (pending.some(order => !order.payment_id || !order.chat)) throw new Error('В базе есть открытый платёж без номера или получателя');
  const open = pending.length;
  if (open && !config.yookassa && !drill) throw new Error('Остались открытые платежи, но ЮKassa не настроена');
  return { devices: devices.length, peers: actual.size, slots, open };
}

export { verifyAccess };
