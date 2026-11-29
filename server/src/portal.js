import { transaction } from './db.js';
import { sha256, newToken, newMemberCode, encryptSecret, decryptSecret } from './crypto.js';
import { hostOfKey, isIpAddress, clientOfKey, withName } from './vpnKey.js';
import { wgAllowed, setPeerAllowed } from './amnezia.js';
import { vpnChanges } from './vpnSnapshot.js';
import { LIMITS, PROTOCOLS, PLATFORMS, BRAND } from './config.js';

// Логика портала без HTTP: её используют и сайт, и команды CLI.
//
// Участник — случайный код (K7M2), ключ на сервере Amnezia называется «код-номер» (K7M2-2).
// Больше ни портал, ни сервер VPN о человеке ничего не знают.

class PortalError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const UNAVAILABLE = 'Сервер VPN сейчас не отвечает. Попробуйте через несколько минут.';

function createPortal({ db, config, amnezia, notify, now = () => Date.now() }) {
  const changes = vpnChanges(db);
  const q = {
    memberById: db.prepare('SELECT * FROM members WHERE id = ?'),
    memberByCode: db.prepare('SELECT * FROM members WHERE code = ?'),
    members: db.prepare("SELECT * FROM members ORDER BY role = 'admin' DESC, created_at"),
    insertMember: db.prepare('INSERT INTO members (code, role, device_limit, status, created_at, telegram_chat, paid_until) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    memberByChat: db.prepare('SELECT * FROM members WHERE telegram_chat = ?'),
    setMemberStatus: db.prepare('UPDATE members SET status = ? WHERE id = ?'),
    setPauseState: db.prepare('UPDATE members SET status = ?, pause_reason = ?, traffic_paused = ? WHERE id = ?'),
    setDeviceLimit: db.prepare('UPDATE members SET device_limit = ? WHERE id = ?'),
    deleteMember: db.prepare('DELETE FROM members WHERE id = ?'),

    insertInvite: db.prepare('INSERT INTO invites (token_hash, member_id, created_at, expires_at) VALUES (?, ?, ?, ?)'),
    inviteByHash: db.prepare('SELECT * FROM invites WHERE token_hash = ?'),
    inviteOf: db.prepare('SELECT MAX(expires_at) AS expires_at FROM invites WHERE member_id = ?'),
    deleteInvitesOf: db.prepare('DELETE FROM invites WHERE member_id = ?'),
    deleteExpiredInvites: db.prepare('DELETE FROM invites WHERE expires_at <= ?'),

    insertToken: db.prepare('INSERT INTO access_tokens (token_hash, member_id, created_at) VALUES (?, ?, ?)'),
    insertTokenVia: db.prepare('INSERT INTO access_tokens (token_hash, member_id, created_at, via) VALUES (?, ?, ?, ?)'),
    deleteTokensVia: db.prepare('DELETE FROM access_tokens WHERE member_id = ? AND via = ?'),
    tokenByHash: db.prepare('SELECT * FROM access_tokens WHERE token_hash = ?'),
    countTokensOf: db.prepare('SELECT COUNT(*) AS n FROM access_tokens WHERE member_id = ?'),
    deleteTokensOf: db.prepare('DELETE FROM access_tokens WHERE member_id = ?'),

    deviceById: db.prepare('SELECT * FROM devices WHERE id = ?'),
    // у ключа покупателя — его место: slot_until — до когда оплачен (у семьи и админа NULL)
    devicesOf: db.prepare('SELECT d.*, s.id AS slot_id, s.until AS slot_until FROM devices d LEFT JOIN slots s ON s.device_id = d.id WHERE d.member_id = ? AND d.revoked_at IS NULL ORDER BY d.number'),
    countDevicesOf: db.prepare('SELECT COUNT(*) AS n FROM devices WHERE member_id = ? AND revoked_at IS NULL'),
    maxNumberOf: db.prepare('SELECT COALESCE(MAX(number), 0) AS n FROM devices WHERE member_id = ?'),
    insertDevice: db.prepare('INSERT INTO devices (member_id, number, platform, protocol, label, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
    fillDevice: db.prepare('UPDATE devices SET client_id = ?, host = ?, key_enc = ? WHERE id = ? AND revoked_at IS NULL'),
    revokeDevice: db.prepare('UPDATE devices SET revoked_at = ?, key_enc = NULL WHERE id = ?'),
    deleteDevice: db.prepare('DELETE FROM devices WHERE id = ?'),
    stalePending: db.prepare('SELECT * FROM devices WHERE client_id IS NULL AND revoked_at IS NULL AND created_at <= ?'),
    ipHosts: db.prepare('SELECT DISTINCT host FROM devices WHERE revoked_at IS NULL AND host IS NOT NULL'),
    activeClientIds: db.prepare('SELECT client_id FROM devices WHERE client_id IS NOT NULL AND revoked_at IS NULL'),
    awgKeys: db.prepare("SELECT * FROM devices WHERE revoked_at IS NULL AND key_enc IS NOT NULL AND protocol = 'amneziawg3'"),
    slotsOf: db.prepare('SELECT s.*, d.number, d.platform, d.label FROM slots s LEFT JOIN devices d ON d.id = s.device_id WHERE s.member_id = ? ORDER BY d.number IS NULL, d.number, s.until, s.id'),
    freeSlot: db.prepare('SELECT id FROM slots WHERE member_id = ? AND device_id IS NULL AND until > ? ORDER BY until DESC, id LIMIT 1'),
    takeSlot: db.prepare('UPDATE slots SET device_id = ? WHERE id = ? AND device_id IS NULL'),
    releaseSlot: db.prepare('UPDATE slots SET device_id = NULL WHERE device_id = ?'),
    deviceByClient: db.prepare(`SELECT m.code, d.number FROM devices d JOIN members m ON m.id = d.member_id
      WHERE d.client_id = ? AND d.revoked_at IS NULL`),
    pendingNames: db.prepare(`SELECT m.code, d.number FROM devices d JOIN members m ON m.id = d.member_id
      WHERE d.client_id IS NULL AND d.revoked_at IS NULL`),

    insertEvent: db.prepare('INSERT INTO events (at, type, member_code, details) VALUES (?, ?, ?, ?)'),
    recentEvents: db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?')
  };

  const log = (type, code = null, details = null) => q.insertEvent.run(now(), type, code, details);
  // срок места ключа кончился: ключ должен быть выключен, даже если участник не на паузе
  const slotEnded = (device) => device.slot_until !== null && device.slot_until !== undefined && device.slot_until <= now();
  const clientName = (member, number) => `${member.code}-${number}`;
  const aad = (deviceId) => `device:${deviceId}`;

  function requireMember(memberId) {
    const member = q.memberById.get(memberId);
    if (!member) throw new PortalError(404, 'Участник не найден');
    return member;
  }

  function checkLimit(value) {
    const limit = Number(value);
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new PortalError(400, 'Лимит устройств — от 1 до 20');
    return limit;
  }

  function issueInvite(memberId) {
    const token = newToken();
    const time = now();
    q.insertInvite.run(sha256(token), memberId, time, time + LIMITS.inviteTtl);
    return token;
  }

  // Новый участник и одноразовое приглашение для него. Покупатель из бота (role 'client',
  // shop.js) — со своим чатом Telegram и сроком доступа; createMember для него вызывается
  // внутри транзакции магазина, поэтому своей транзакции тогда не открывает.
  function createMember({ role = 'member', deviceLimit = config.defaultDeviceLimit, telegramChat = null, paidUntil = null, inTransaction = false } = {}) {
    if (role !== 'member' && role !== 'admin' && role !== 'client') throw new PortalError(400, 'Неизвестная роль');
    const limit = checkLimit(deviceLimit);
    const create = () => {
      let code;
      do code = newMemberCode();
      while (q.memberByCode.get(code));
      const id = Number(q.insertMember.run(code, role, limit, 'invited', now(), telegramChat, paidUntil).lastInsertRowid);
      log('member_created', code, role);
      return { member: q.memberById.get(id), inviteToken: issueInvite(id) };
    };
    return inTransaction ? create() : transaction(db, create);
  }

  const memberByChat = (chat) => q.memberByChat.get(String(chat)) ?? null;

  // Новое приглашение взамен потерянной ссылки: прежние приглашения и личные ссылки
  // перестают работать сразу, ключи на устройствах остаются
  function relinkMember(memberId) {
    return transaction(db, () => {
      const member = requireMember(memberId);
      q.deleteInvitesOf.run(member.id);
      q.deleteTokensOf.run(member.id);
      log('relink', member.code);
      return { member, inviteToken: issueInvite(member.id) };
    });
  }

  // Приглашение без использования: страницу по ссылке открывают и предпросмотры мессенджеров
  function peekInvite(token) {
    const invite = q.inviteByHash.get(sha256(token));
    if (!invite || invite.expires_at <= now()) return null;
    return q.memberById.get(invite.member_id);
  }

  function activateInvite(token) {
    const result = transaction(db, () => {
      const invite = q.inviteByHash.get(sha256(token));
      if (!invite || invite.expires_at <= now()) {
        throw new PortalError(410, 'Приглашение недействительно или истекло. Попросите новое.');
      }
      q.deleteInvitesOf.run(invite.member_id);
      q.deleteTokensOf.run(invite.member_id);
      const member = q.memberById.get(invite.member_id);
      if (member.status === 'invited') q.setMemberStatus.run('active', member.id);
      const accessToken = newToken();
      q.insertToken.run(sha256(accessToken), member.id, now());
      log('invite_activated', member.code);
      return { member: q.memberById.get(member.id), accessToken };
    });
    notify(`🔑 ${result.member.code}: приглашение открыто`);
    return result;
  }

  const memberByCode = (code) => (typeof code === 'string' ? q.memberByCode.get(code.trim().toUpperCase()) ?? null : null);

  function memberByToken(token) {
    if (typeof token !== 'string' || !token || token.length > 100) return null;
    const row = q.tokenByHash.get(sha256(token));
    const member = row ? q.memberById.get(row.member_id) : null;
    // sessionVia: 'tg' — вход из мини-приложения Telegram, null — по личной ссылке
    return member ? { ...member, sessionVia: row.via ?? null } : null;
  }

  // Вход из мини-приложения Telegram: чат уже проверен по подписи (miniApp.js). Покупатель
  // получает свой вход «tg» рядом с личной ссылкой: ссылка в браузере продолжает работать,
  // прежний вход «tg» заменяется. Приглашение, которое ещё не открывали, считается принятым.
  // Админ так не входит: у него нет чата покупателя, админка — по личной ссылке.
  function telegramLogin(chat) {
    return transaction(db, () => {
      const member = memberByChat(chat);
      if (!member || member.role === 'admin') return null;
      if (member.status === 'invited') {
        q.setMemberStatus.run('active', member.id);
        log('invite_activated', member.code, 'мини-приложение Telegram');
      }
      q.deleteTokensVia.run(member.id, 'tg');
      const accessToken = newToken();
      q.insertTokenVia.run(sha256(accessToken), member.id, now(), 'tg');
      return { member: q.memberById.get(member.id), accessToken };
    });
  }

  // Новая личная ссылка по просьбе самого участника (старую кто-то мог увидеть)
  function rotateAccessToken(memberId) {
    return transaction(db, () => {
      const member = requireMember(memberId);
      q.deleteTokensOf.run(member.id);
      const accessToken = newToken();
      q.insertToken.run(sha256(accessToken), member.id, now());
      log('link_rotated', member.code);
      return accessToken;
    });
  }

  const devicesOf = (memberId) => q.devicesOf.all(memberId);

  // Метка ключа, который админ выдаёт из админки («кухня-планшет»): видна только в портале,
  // на сервер VPN и в Telegram не уходит — там по-прежнему «код-номер»
  function checkLabel(value) {
    const label = (value ?? '').trim();
    if (!label) return null;
    if (label.length > 40 || /[\u0000-\u001f\u007f]/.test(label)) throw new PortalError(400, 'Метка — до 40 символов');
    return label;
  }

  // Лимит устройств — только для участников: админ выдаёт ключи и за других
  async function addDevice(memberId, { platform, protocol, label = null }) {
    if (!PLATFORMS[platform]) throw new PortalError(400, 'Выберите платформу из списка');
    if (!config.protocols.includes(protocol)) throw new PortalError(400, 'Этот протокол на сервере не включён');
    const note = checkLabel(label);

    // Сначала место в базе (лимит проверяется в той же транзакции), потом ключ на сервере:
    // два одновременных нажатия не обойдут лимит
    const { member, device } = transaction(db, () => {
      const member = requireMember(memberId);
      if (member.status !== 'active') throw new PortalError(403, 'Доступ приостановлен');
      // покупателю ключ — только на свободное оплаченное место; у семьи — лимит устройств
      const slot = member.role === 'client' ? q.freeSlot.get(member.id, now()) : null;
      if (member.role === 'client' && !slot) {
        throw new PortalError(409, 'Свободных оплаченных мест нет. Отзовите ненужное устройство или купите ещё одно в боте.');
      }
      if (member.role === 'member' && q.countDevicesOf.get(member.id).n >= member.device_limit) {
        throw new PortalError(409, `Лимит устройств: ${member.device_limit}. Отзовите ненужное устройство или попросите админа увеличить лимит.`);
      }
      const number = q.maxNumberOf.get(member.id).n + 1;
      const id = Number(q.insertDevice.run(member.id, number, platform, protocol, note, now()).lastInsertRowid);
      if (slot) q.takeSlot.run(id, slot.id);
      return { member, device: q.deviceById.get(id) };
    });
    const name = clientName(member, device.number);

    let client;
    try {
      client = await serial(() => createKey(name, protocol));
    } catch (err) {
      q.deleteDevice.run(device.id);
      log('device_failed', member.code, err.message);
      notify(`⚠️ ${name}: не удалось выдать ключ — ${err.message}`);
      throw new PortalError(502, UNAVAILABLE);
    }

    let host = null;
    try {
      host = hostOfKey(client.config);
    } catch {
      host = null;
    }
    // в приложении AmneziaVPN сервер называется именем сервиса
    const sealed = encryptSecret(config.keyEncryptionKey, withName(client.config, BRAND), aad(device.id));
    if (q.fillDevice.run(client.id, host, sealed, device.id).changes === 0) {
      // устройство удалили, пока сервер создавал ключ: ключ на сервере не нужен
      await amnezia.deleteClient({ id: client.id, protocol }).catch(() => {});
      throw new PortalError(410, 'Устройство удалено');
    }
    log('device_added', member.code, `${device.number} ${platform} ${protocol}`);
    notify(`📱 ${name}: новый ключ ${PROTOCOLS[protocol]}, ${PLATFORMS[platform]}`);
    if (!host || isIpAddress(host)) {
      notify(`⚠️ ${name}: в ключе адрес «${host}», а не имя DuckDNS. Проверьте VPN_HOST в .env`);
    }
    return q.deviceById.get(device.id);
  }

  // Адрес ключа AmneziaWG внутри VPN (10.8.1.N) — из ключа vpn://; null — не прочитать
  function keyAddress(key) {
    try {
      return clientOfKey(key)?.address ?? null;
    } catch {
      return null;
    }
  }
  const storedAddress = (device) => (device.key_enc && device.protocol === 'amneziawg3' ? keyAddress(deviceKey(device)) : null);

  // amnezia-api даёт новому ключу первый адрес, не занятый работающими ключами. Ключ на паузе
  // (AllowedIPs 0.0.0.0/32) для него адреса не держит — и новый ключ мог получить адрес ключа на
  // паузе: после включения у двух ключей один адрес, и VPN работает только у одного. Поэтому адрес
  // нового ключа сверяется с сохранёнными ключами всех устройств портала. Занятый — этот ключ
  // придерживается (следующий получит другой адрес), в конце придержанные удаляются.
  async function createKey(name, protocol) {
    const held = [];
    try {
      let client = await amnezia.createClient({ name, protocol });
      if (protocol !== 'amneziawg3') return client;
      const reserved = new Set(q.awgKeys.all().map(storedAddress).filter(Boolean));
      while (reserved.has(keyAddress(client.config))) {
        held.push(client);
        if (held.length > reserved.size) throw new Error('нет свободного адреса для ключа');
        client = await amnezia.createClient({ name, protocol });
      }
      if (held.length) log('key_address_skipped', null, `${name}: ${held.map((h) => keyAddress(h.config)).join(', ')}`);
      return client;
    } finally {
      for (const h of held) {
        await amnezia.deleteClient({ id: h.id, protocol }).catch((err) => notify(`⚠️ ${name}: не удалось удалить временный ключ — ${err.message}. Удалите его в админке, «Ключи вне портала»`));
      }
    }
  }

  // Работающие ключи AmneziaWG по адресам: «10.8.1.5/32» → [client_id, …]
  function holdersOf(wgConfig) {
    const holders = new Map();
    for (const [id, ips] of wgAllowed(wgConfig)) {
      for (const ip of ips) {
        if (ip === '0.0.0.0/32') continue;
        holders.set(ip, [...(holders.get(ip) ?? []), id]);
      }
    }
    return holders;
  }
  const keyName = (clientId) => {
    const row = q.deviceByClient.get(clientId);
    return row ? `${row.code}-${row.number}` : 'ключ не из портала';
  };

  // Перед возобновлением: устройства, чей адрес (из сохранённого ключа) уже у другого работающего
  // ключа. Их не включать: amnezia-api вернёт ключу запомненный адрес и отберёт его у того, кто
  // сейчас работает. Нет связи с amnezia-api — проверки нет, ключи включаются как обычно
  async function busyOnResume(member) {
    let wgConfig = null;
    try {
      wgConfig = (await amnezia.serverBackup())?.amneziaWg3?.wgConfig ?? null;
    } catch {
      wgConfig = null;
    }
    const busy = new Set();
    if (!wgConfig) return busy;
    const holders = holdersOf(wgConfig);
    for (const device of q.devicesOf.all(member.id)) {
      const address = storedAddress(device);
      const others = (holders.get(`${address}/32`) ?? []).filter((id) => id !== device.client_id);
      if (address && others.length) busy.add(device.id);
    }
    return busy;
  }

  // Устройство участника с готовым ключом; чужое или отозванное — «не найдено»
  function deviceOf(memberId, deviceId) {
    const device = q.deviceById.get(deviceId);
    if (!device || device.member_id !== memberId || device.revoked_at) throw new PortalError(404, 'Устройство не найдено');
    if (!device.key_enc) throw new PortalError(409, 'Ключ ещё создаётся, обновите страницу через минуту');
    return device;
  }

  // ключи, выданные до переименования, показываются уже с именем сервиса (ключ тот же)
  const deviceKey = (device) => withName(decryptSecret(config.keyEncryptionKey, device.key_enc, aad(device.id)), BRAND);

  async function removeFromServer(member, device) {
    if (device.client_id) {
      try {
        await amnezia.deleteClient({ id: device.client_id, protocol: device.protocol });
      } catch (err) {
        notify(`⚠️ ${clientName(member, device.number)}: не удалось отозвать ключ — ${err.message}`);
        throw new PortalError(502, UNAVAILABLE);
      }
    }
    q.revokeDevice.run(now(), device.id);
    q.releaseSlot.run(device.id);
  }

  async function revokeDevice(memberId, deviceId) {
    const member = requireMember(memberId);
    const device = deviceOf(member.id, deviceId);
    await removeFromServer(member, device);
    log('device_revoked', member.code, String(device.number));
    notify(`🗑 ${clientName(member, device.number)}: ключ отозван`);
  }

  // Админов не приостанавливают и не удаляют через сайт: так нельзя случайно запереть себя
  function requireRegular(member) {
    if (member.role === 'admin') throw new PortalError(400, 'Это админ: его нельзя приостановить или удалить');
  }

  // Изменения ключей на сервере — по одному: проверка ключей (repairKeys) пишет awg0.conf целиком
  let chain = Promise.resolve();
  const serial = (fn) => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
  };

  // Пауза без смены ключей: на сервере ключи выключаются, после возобновления работают снова.
  // amnezia-api включает ключ по адресу, который запомнил при паузе; после переезда (загрузка
  // бэкапа) он эти адреса теряет, и «возобновить» молча ничего не делает. Поэтому после
  // возобновления портал проверяет ключи сам и, если нужно, возвращает адрес из сохранённого ключа.
  // reason — почему пауза: admin, expired (конец срока), traffic (лимит трафика; trafficPeriod —
  // за какой период). quiet — без сообщения админу (массовые операции и лимит трафика пишут сами).
  // repair: false — не проверять ключи после возобновления (массовое включение проверит один раз).
  async function setPaused(memberId, paused, { reason = 'admin', trafficPeriod = null, quiet = false, repair = true, expectedPauseReason = null } = {}) {
    const member = requireMember(memberId);
    requireRegular(member);
    if (!paused && member.status !== 'paused') throw new PortalError(400, 'Участник не на паузе');
    const status = paused ? 'disabled' : 'active';
    const changed = await serial(async () => {
      if (!paused && expectedPauseReason !== null) {
        const current = requireMember(memberId);
        if (current.status !== 'paused' || current.pause_reason !== expectedPauseReason) return false;
      }
      // занятые адреса — устройство остаётся выключенным, проверка ключей ниже скажет админу
      const busy = paused ? new Set() : await busyOnResume(member);
      for (const device of q.devicesOf.all(member.id)) {
        // ключ с закончившимся сроком места не включается вместе с участником
        if (!device.client_id || busy.has(device.id) || (!paused && slotEnded(device))) continue;
        try {
          await amnezia.setStatus({ id: device.client_id, protocol: device.protocol, status });
        } catch (err) {
          throw new PortalError(502, `${UNAVAILABLE} (${err.message})`);
        }
      }
      q.setPauseState.run(paused ? 'paused' : 'active', paused ? reason : null, paused && reason === 'traffic' ? trafficPeriod : null, member.id);
      return true;
    });
    if (!changed) return;
    log(paused ? 'member_paused' : 'member_resumed', member.code, paused && reason !== 'admin' ? reason : null);
    if (!quiet) notify(paused ? `⏸ ${member.code}: доступ приостановлен` : `▶️ ${member.code}: доступ возобновлён`);
    if (paused || !repair) return;
    await repairAfterResume(member.code, { memberId: member.id });
  }

  // После возобновления: включились ли ключи (amnezia-api мог забыть их адреса — repairKeys)
  async function repairAfterResume(label, options) {
    try {
      const r = await repairKeys(options);
      if (r.fixed.length) notify(`🔧 ${r.fixed.map((x) => x.name).join(', ')}: ключи не включились — вернул им адреса из сохранённых ключей, VPN работает`);
      if (r.failed.length) notify(`⚠️ ${r.failed.map((x) => `${x.name} — ${x.reason}`).join('; ')}. Удалите это устройство и выдайте новый ключ`);
    } catch (err) {
      notify(`⚠️ ${label}: не удалось проверить, включились ли ключи (${err.message}). Проверка вручную: docker compose exec portal npm run -s cli -- repair-keys`);
    }
  }

  // Ключ покупателя по сроку его места: кончился — выключить, продлили — включить (если сам
  // участник не на паузе). Включение — с теми же предосторожностями, что «Возобновить»:
  // занятый адрес не отбирается, после включения ключ проверяется
  async function setDeviceEnabled(memberId, deviceId, enabled) {
    const member = requireMember(memberId);
    const device = q.devicesOf.all(member.id).find((d) => d.id === deviceId);
    if (!device?.client_id) return false;
    if (enabled && member.status === 'paused') return false;
    await serial(async () => {
      const busy = enabled ? await busyOnResume(member) : new Set();
      if (busy.has(device.id)) return;
      try {
        await amnezia.setStatus({ id: device.client_id, protocol: device.protocol, status: enabled ? 'active' : 'disabled' });
      } catch (err) {
        throw new PortalError(502, `${UNAVAILABLE} (${err.message})`);
      }
    });
    if (enabled) await repairAfterResume(clientName(member, device.number), { memberId: member.id });
    return true;
  }

  // Отозвать ключ без участника — конец срока места (shop.js)
  async function dropDevice(memberId, deviceId) {
    const member = requireMember(memberId);
    const device = q.devicesOf.all(member.id).find((d) => d.id === deviceId);
    if (!device) return;
    await removeFromServer(member, device);
    log('device_revoked', member.code, `${device.number}, срок закончился`);
  }

  const slotsOf = (memberId) => q.slotsOf.all(memberId);

  // «Выключить всех»: все участники с доступом (не админы) — на паузу админа
  async function pauseAll() {
    const targets = q.members.all().filter((m) => m.role !== 'admin' && m.status === 'active');
    const done = [];
    const failed = [];
    for (const m of targets) {
      try {
        await setPaused(m.id, true, { quiet: true });
        done.push(m.code);
      } catch (err) {
        failed.push(`${m.code} — ${err.message}`);
      }
    }
    log('all_paused', null, String(done.length));
    notify(`⏸ Выключены все участники: ${done.length}${failed.length ? `. Не вышло: ${failed.join('; ')}` : ''}`);
    return { done, failed };
  }

  // «Включить всех»: тех, кого выключил админ. Покупателей с закончившимся сроком и тех, кто
  // исчерпал лимит трафика, не включает — у них своя причина паузы. Ключи — одной проверкой в конце
  async function resumeAll() {
    const time = now();
    const paused = q.members.all().filter((m) => m.role !== 'admin' && m.status === 'paused');
    const expired = (m) => m.role === 'client' && m.paid_until && m.paid_until <= time;
    const targets = paused.filter((m) => (m.pause_reason ?? 'admin') === 'admin' && !expired(m));
    const skipped = paused.filter((m) => !targets.includes(m)).map((m) => `${m.code} (${m.pause_reason === 'traffic' ? 'лимит трафика' : 'срок закончился'})`);
    const done = [];
    const failed = [];
    for (const m of targets) {
      try {
        await setPaused(m.id, false, { quiet: true, repair: false });
        done.push(m.code);
      } catch (err) {
        failed.push(`${m.code} — ${err.message}`);
      }
    }
    log('all_resumed', null, String(done.length));
    notify(`▶️ Включены все участники: ${done.length}${skipped.length ? `. Не включены: ${skipped.join(', ')}` : ''}${failed.length ? `. Не вышло: ${failed.join('; ')}` : ''}`);
    if (done.length) await repairAfterResume('Включить всех', {});
    return { done, skipped, failed };
  }

  // Ключи на сервере против базы портала (AmneziaWG). У участника не на паузе ключ с адресом паузы
  // (0.0.0.0/32) — вернуть ему адрес из сохранённого ключа устройства; у участника на паузе
  // работающий ключ — поставить на паузу. Запись — загрузкой awg0.conf через amnezia-api
  // (POST /server/backup, как при переезде); перед ней — сверка, что ключи на сервере не менялись.
  // apply: false — только показать. memberId — только этого участника.
  function repairKeys({ apply = true, memberId = null } = {}) {
    return serial(async () => {
      const backup = await amnezia.serverBackup();
      const part = backup?.amneziaWg3;
      if (!part?.wgConfig) throw new PortalError(502, 'amnezia-api не отдал ключи AmneziaWG');
      const allowed = wgAllowed(part.wgConfig);
      const holders = holdersOf(part.wgConfig);
      const taken = new Set(holders.keys());
      let wgConfig = part.wgConfig;
      const fixed = [];
      const paused = [];
      const failed = [];
      const members = memberId ? [requireMember(memberId)] : q.members.all();
      for (const member of members) {
        for (const device of q.devicesOf.all(member.id)) {
          const shouldWork = member.status !== 'paused' && !slotEnded(device);
          if (!device.client_id || device.protocol !== 'amneziawg3' || !allowed.has(device.client_id)) continue;
          const name = clientName(member, device.number);
          const current = allowed.get(device.client_id);
          const off = !current.length || (current.length === 1 && current[0] === '0.0.0.0/32');
          let info = null;
          try {
            info = device.key_enc ? clientOfKey(deviceKey(device)) : null;
          } catch {
            info = null;
          }
          // кто ещё держит адрес этого устройства (выдан ему, пока устройство было на паузе)
          const rivals = info ? (holders.get(`${info.address}/32`) ?? []).filter((id) => id !== device.client_id) : [];
          const rivalNames = rivals.map(keyName).join(', ');
          if (shouldWork && off) {
            if (!info) {
              failed.push({ name, reason: 'в сохранённом ключе нет адреса' });
            } else if (info.publicKey && info.publicKey !== device.client_id) {
              failed.push({ name, reason: 'сохранённый ключ не от этого устройства' });
            } else if (taken.has(`${info.address}/32`)) {
              failed.push({ name, reason: `адрес ${info.address} уже у ключа ${rivalNames || 'другого устройства'}` });
            } else {
              taken.add(`${info.address}/32`);
              wgConfig = setPeerAllowed(wgConfig, device.client_id, `${info.address}/32`);
              fixed.push({ name, address: info.address });
            }
          } else if (!shouldWork && !off) {
            wgConfig = setPeerAllowed(wgConfig, device.client_id, '0.0.0.0/32');
            paused.push({ name });
          } else if (rivals.length) {
            failed.push({
              name,
              reason: off
                ? `на паузе, а его адрес ${info.address} уже у ключа ${rivalNames} — после включения не заработает`
                // один адрес у двух работающих ключей: VPN работает только у одного из них
                : `адрес ${info.address} одновременно у ключа ${rivalNames} — VPN работает только у одного`
            });
          }
        }
      }
      const changed = wgConfig !== part.wgConfig;
      if (apply && changed) {
        const fresh = (await amnezia.serverBackup())?.amneziaWg3?.wgConfig;
        if (fresh !== part.wgConfig) throw new PortalError(409, 'Ключи на сервере изменились во время проверки — повторите');
        try {
          // generatedAt и serverId amnezia-api требует обязательно; восстанавливается только AmneziaWG
          await amnezia.importServerBackup({
            generatedAt: typeof backup.generatedAt === 'string' ? backup.generatedAt : new Date(now()).toISOString(),
            serverId: backup.serverId ?? null,
            protocols: ['amneziawg3'],
            amneziaWg3: { ...part, wgConfig }
          });
        } catch (err) {
          throw new PortalError(502, `${UNAVAILABLE} (${err.message})`);
        }
        log('keys_repaired', null, [...fixed.map((x) => x.name), ...paused.map((x) => x.name)].join(', '));
      }
      return { fixed, paused, failed, applied: apply && changed };
    });
  }

  async function deleteMember(memberId) {
    const member = requireMember(memberId);
    requireRegular(member);
    for (const device of q.devicesOf.all(member.id)) await removeFromServer(member, device);
    q.deleteMember.run(member.id);
    log('member_deleted', member.code);
    notify(`❌ ${member.code}: участник удалён, ключи отозваны`);
  }

  function setDeviceLimit(memberId, value) {
    const member = requireMember(memberId);
    const limit = checkLimit(value);
    q.setDeviceLimit.run(limit, member.id);
    log('limit_changed', member.code, String(limit));
  }

  function listMembers() {
    const time = now();
    return q.members.all().map((member) => {
      const inviteExpiresAt = q.inviteOf.get(member.id).expires_at;
      return {
        ...member,
        devices: q.devicesOf.all(member.id),
        // у покупателя срок свой у каждого места (ключа)
        slots: member.role === 'client' ? q.slotsOf.all(member.id) : null,
        hasAccess: q.countTokensOf.get(member.id).n > 0,
        inviteExpiresAt: inviteExpiresAt > time ? inviteExpiresAt : null
      };
    });
  }

  // Все ключи на сервере. statuses — состояние каждого ключа по client_id: { online, lastHandshake,
  // traffic, status }. foreign — ключи, выданные мимо портала (в приложении Amnezia): их имена
  // показываются только админу и в базе портала не сохраняются. Ключ, который портал прямо сейчас
  // создаёт, своего client_id ещё не получил — его узнаём по имени «код-номер».
  async function serverKeys() {
    const known = new Set(q.activeClientIds.all().map((row) => row.client_id));
    const pending = new Set(q.pendingNames.all().map((row) => `${row.code}-${row.number}`));
    const statuses = new Map();
    const foreign = [];
    for (const client of await amnezia.listClients()) {
      for (const peer of client.peers) {
        statuses.set(peer.id, peer);
        if (!known.has(peer.id) && !pending.has(client.name)) foreign.push({ ...peer, name: client.name });
      }
    }
    return { statuses, foreign };
  }

  // Адреса в действующих ключах, которые выглядят как IP: ключи перестанут работать при смене IP
  const ipHosts = () => q.ipHosts.all().map((row) => row.host).filter(isIpAddress);

  const recentEvents = (count = 30) => q.recentEvents.all(count);

  async function qrCodes(key) {
    try {
      return await amnezia.qrCodes(key);
    } catch {
      return [];
    }
  }

  // Периодическая уборка: истёкшие приглашения и брошенные ключи. Брошенный — процесс упал
  // посреди создания ключа; если клиент успел появиться на сервере, он удаляется по имени.
  const cleanPending = changes.track(async (stale) => {
    const clients = await amnezia.listClients();
    for (const device of stale) {
      const member = q.memberById.get(device.member_id);
      const name = clientName(member, device.number);
      for (const peer of clients.find((c) => c.name === name)?.peers ?? []) {
        await amnezia.deleteClient({ id: peer.id, protocol: peer.protocol });
      }
      q.deleteDevice.run(device.id);
      log('pending_cleaned', member.code, String(device.number));
    }
    return stale.length;
  });

  async function sweep() {
    q.deleteExpiredInvites.run(now());
    const stale = q.stalePending.all(now() - LIMITS.pendingTtl);
    return stale.length ? cleanPending(stale) : 0;
  }

  const repair = changes.track(repairKeys);

  return {
    createMember,
    relinkMember,
    peekInvite,
    activateInvite,
    memberByToken,
    telegramLogin,
    memberByCode,
    memberByChat,
    memberById: (id) => q.memberById.get(id) ?? null,
    rotateAccessToken,
    devicesOf,
    addDevice: changes.track(addDevice),
    deviceOf,
    deviceKey,
    revokeDevice: changes.track(revokeDevice),
    setPaused: changes.track(setPaused),
    setDeviceEnabled: changes.track(setDeviceEnabled),
    dropDevice: changes.track(dropDevice),
    slotsOf,
    pauseAll: changes.track(pauseAll),
    resumeAll: changes.track(resumeAll),
    repairKeys: (options) => options?.apply === false ? repairKeys(options) : repair(options),
    deleteMember: changes.track(deleteMember),
    setDeviceLimit,
    listMembers,
    serverKeys,
    ipHosts,
    recentEvents,
    qrCodes,
    sweep,
    waitForVpnChanges: changes.idle,
    clientName
  };
}

export { createPortal, PortalError };
