// Настройки портала из переменных окружения (см. server/.env.example)

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// Протоколы amnezia-api, которые портал умеет выдавать. amneziawg — AWG 1.5 (контейнер
// amnezia-awg), его оставляем только для старых серверов.
// Название сервиса: на сайте, в боте и в ключах — так сервер называется в приложении AmneziaVPN
const BRAND = 'Nomad VPN';

const PROTOCOLS = {
  amneziawg3: 'AmneziaWG',
  xray: 'Xray (VLESS + REALITY)',
  amneziawg: 'AmneziaWG 1.5'
};

const PLATFORMS = {
  ios: 'iPhone / iPad',
  android: 'Android',
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
  androidtv: 'Android TV'
};

class ConfigError extends Error {}

// Ключ шифрования выданных ключей VPN: 32 байта в base64 (openssl rand -base64 32) или hex
function parseKey(value) {
  const text = (value ?? '').trim();
  const key = /^[0-9a-f]{64}$/i.test(text) ? Buffer.from(text, 'hex') : Buffer.from(text, 'base64');
  if (key.length !== 32) throw new ConfigError('KEY_ENCRYPTION_KEY: нужно 32 байта (openssl rand -base64 32)');
  return key;
}

function loadConfig(env = process.env) {
  const required = (name) => {
    const value = env[name]?.trim();
    if (!value) throw new ConfigError(`Не задана переменная ${name}`);
    return value;
  };

  const publicUrl = new URL(required('PUBLIC_URL'));
  // Xray отложен: поддержка в коде есть, включается так: PROTOCOLS=amneziawg3,xray
  const protocols = (env.PROTOCOLS || 'amneziawg3')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const protocol of protocols) {
    if (!PROTOCOLS[protocol]) throw new ConfigError(`PROTOCOLS: неизвестный протокол ${protocol}`);
  }
  if (!protocols.length) throw new ConfigError('PROTOCOLS: нужен хотя бы один протокол');

  const deviceLimit = Number(env.DEFAULT_DEVICE_LIMIT || 4);
  if (!Number.isInteger(deviceLimit) || deviceLimit < 1 || deviceLimit > 20) {
    throw new ConfigError('DEFAULT_DEVICE_LIMIT: целое число от 1 до 20');
  }

  // ЮKassa (shop.js, yookassa.js): оба ключа или ни одного
  const shopId = env.YOOKASSA_SHOP_ID?.trim() || '';
  const secretKey = env.YOOKASSA_SECRET_KEY?.trim() || '';
  if (Boolean(shopId) !== Boolean(secretKey)) throw new ConfigError('ЮKassa: нужны оба ключа — YOOKASSA_SHOP_ID и YOOKASSA_SECRET_KEY');
  if (shopId && !/^\d{1,12}$/.test(shopId)) throw new ConfigError('YOOKASSA_SHOP_ID: номер магазина — только цифры (ЮKassa → Интеграция → Ключи API)');
  if (secretKey && !/^(live|test)_[A-Za-z0-9_-]{10,200}$/.test(secretKey)) throw new ConfigError('YOOKASSA_SECRET_KEY: секретный ключ начинается с live_ или test_');

  return {
    port: Number(env.PORT) || 8080,
    dbPath: env.DB_PATH || './data/portal.sqlite',
    publicUrl: publicUrl.origin,
    // Имя DuckDNS в ключах VPN; портал его только проверяет (команда check), ключи собирает amnezia-api
    vpnHost: env.VPN_HOST?.trim() || null,
    // Cookie с флагом Secure браузер отдаёт только по HTTPS; для локального запуска по HTTP — COOKIE_SECURE=0
    cookieSecure: env.COOKIE_SECURE !== '0',
    trustProxy: env.TRUST_PROXY === '1',
    amneziaApiUrl: env.AMNEZIA_API_URL || 'http://amnezia-api:4001',
    amneziaApiKey: required('AMNEZIA_API_KEY'),
    protocols,
    defaultDeviceLimit: deviceLimit,
    keyEncryptionKey: parseKey(required('KEY_ENCRYPTION_KEY')),
    appDownloadUrl: env.APP_DOWNLOAD_URL || 'https://amnezia.org/ru/downloads',
    // iPhone с российским Apple ID: AmneziaVPN в App Store РФ удалён (по требованию РКН), его
    // замена от тех же разработчиков — DefaultVPN, ключи vpn:// те же. Ссылка без региона —
    // App Store открывает её в стране аккаунта
    iosRuAppUrl: env.APP_IOS_RU_URL || 'https://apps.apple.com/app/defaultvpn/id6744725017',
    // Бот админа. Чат подключается из админки (кнопка «Подключить Telegram») и хранится в базе;
    // TELEGRAM_CHAT_ID нужен, только чтобы задать чат вручную, например группу
    telegram: env.TELEGRAM_BOT_TOKEN?.trim()
      ? { token: env.TELEGRAM_BOT_TOKEN.trim(), chatId: env.TELEGRAM_CHAT_ID?.trim() || null }
      : null,
    // Сторож IP: обновляет записи DuckDNS при смене IP сервера (watchdog.js)
    duckdns: env.DUCKDNS_TOKEN?.trim() ? { token: env.DUCKDNS_TOKEN.trim() } : null,
    // Бэкап: открытый ключ age админа (backup.js). Пусто — бэкап не делается
    // DISPATCHER_AGE_RECIPIENT — второй ключ: бэкап может расшифровать и диспетчер в РФ (dispatcher/)
    backup: { recipient: env.BACKUP_AGE_RECIPIENT?.trim() || null, dispatcher: env.DISPATCHER_AGE_RECIPIENT?.trim() || null },
    // Оплата через ЮKassa. Пусто — заказы подтверждает админ вручную
    yookassa: shopId ? { shopId, secretKey, test: secretKey.startsWith('test_') } : null
  };
}

const LIMITS = {
  inviteTtl: 3 * DAY,
  // Ключ, который создаётся дольше этого срока, считается брошенным (процесс упал посреди
  // запроса к amnezia-api): строка удаляется, а клиент на сервере — если успел появиться
  pendingTtl: 10 * MINUTE,
  sweepInterval: 10 * MINUTE,
  // учёт трафика: показания счётчиков сервера VPN — раз в столько (traffic.js)
  trafficInterval: 5 * MINUTE,
  browserSessionTtl: 7 * DAY,
  telegramSessionTtl: DAY,
  adminSessionTtl: 8 * HOUR,
  personalLinkTtl: 90 * DAY,
  adminLinkTtl: 30 * DAY,
  legacyAdminLinkTtl: 7 * DAY,
  adminFreshTtl: 10 * MINUTE,
  adminCodeTtl: 5 * MINUTE,
  adminCodeAttempts: 5,
  maxBodyBytes: 4 * 1024
};

export { loadConfig, ConfigError, LIMITS, PROTOCOLS, PLATFORMS, MINUTE, HOUR, DAY, BRAND };
