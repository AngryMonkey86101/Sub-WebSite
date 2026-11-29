import { CYCLE_DAYS, periodEnd, shortDate } from './traffic.js';
import { PROTOCOLS, PLATFORMS } from './config.js';
import { formatMsk, formatRub, periodLabel, parsePeriodKey, devicesLabel, DEVICE_OPTIONS, MAX_PERIODS, PAY_INFO_MAX, REFERRAL_TEXT_MAX } from './shop.js';

// HTML-страницы портала. Всё, что подставляется в разметку, экранируется; сырой HTML —
// только из других шаблонов этого файла. Внешних шрифтов, CDN и счётчиков нет: браузер
// члена семьи не обращается ни к кому, кроме портала.

class Raw {
  constructor(value) {
    this.value = value;
  }
}

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function render(value) {
  if (value instanceof Raw) return value.value;
  if (Array.isArray(value)) return value.map(render).join('');
  if (value === null || value === undefined || value === false) return '';
  return String(value).replace(/[&<>"']/g, (c) => ESCAPES[c]);
}

function html(strings, ...values) {
  let out = strings[0];
  values.forEach((value, i) => {
    out += render(value) + strings[i + 1];
  });
  return new Raw(out);
}

const pad = (n) => String(n).padStart(2, '0');
function formatDate(ms) {
  const d = new Date(ms);
  return `${pad(d.getUTCDate())}.${pad(d.getUTCMonth() + 1)}.${d.getUTCFullYear()}`;
}

function formatAgo(seconds, nowMs) {
  const minutes = Math.floor((nowMs / 1000 - seconds) / 60);
  if (minutes < 2) return 'только что';
  if (minutes < 60) return `${minutes} мин назад`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} ч назад`;
  return `${Math.floor(minutes / 1440)} дн назад`;
}

function formatBytes(bytes) {
  const units = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit && value < 10 ? 1 : 0).replace('.', ',')} ${units[unit]}`;
}

// Состояние ключа на сервере для человека. Xray рукопожатий не сообщает — только трафик,
// и то если в amnezia-api включена статистика Xray.
// monthly — рядом показан трафик за период (traffic.js): счётчик сервера (с его запуска) не нужен
function deviceStatus(device, peer, nowMs, { monthly = false } = {}) {
  if (!peer) return '';
  if (peer.status === 'disabled') return 'приостановлен';
  if (peer.online) return 'в сети';
  if (peer.lastHandshake > 0) return `был в сети ${formatAgo(peer.lastHandshake, nowMs)}`;
  const traffic = peer.traffic.received + peer.traffic.sent;
  if (traffic > 0) return monthly ? 'подключался' : `трафик ${formatBytes(traffic)}`;
  return device.protocol === 'xray' ? '' : 'ещё не подключался';
}

// section — раздел для навигации админа: 'cabinet', 'admin' или 'shop'
// miniApp — страница внутри Telegram: тема Telegram и сигнал «готово» (static/tg.js)
const hasShortcut = (member) => member?.role !== 'admin' && Boolean(member?.sessionLinkHash);

function layout({ title, member, body, section, miniApp = member?.sessionVia === 'tg' }) {
  const current = (name) => (section === name ? 'page' : 'false');
  return html`<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="theme-color" content="#2563eb">
<meta name="apple-mobile-web-app-title" content="Nomad VPN">
<title>${title} · Nomad VPN</title>
<link rel="icon" href="/static/icon-192.png">
<link rel="apple-touch-icon" href="/static/icon-180.png">
${hasShortcut(member) ? html`<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials">` : ''}
<link rel="stylesheet" href="/static/style.css">
<script src="/static/app.js" defer></script>
${miniApp ? html`<script src="/static/tg.js" defer></script>` : ''}
</head>
<body>
<header>
  <a class="brand" href="/">Nomad VPN</a>
  ${member
    ? html`<nav class="who">
    <span>Участник <b>${member.code}</b></span>
    ${member.role === 'admin'
      ? html`<a href="/" aria-current="${current('cabinet')}">Мои устройства</a>
    <a href="/admin" aria-current="${current('admin')}">Админка</a>
    <a href="/admin/shop" aria-current="${current('shop')}">Продажи</a>`
      : ''}
    <form method="post" action="/logout"><button type="submit">Выйти</button></form>
  </nav>`
    : ''}
</header>
<main>
${body}
</main>
</body>
</html>`;
}

const copyField = (id, value, rows = 3) => html`
  <textarea id="${id}" readonly rows="${rows}" spellcheck="false">${value}</textarea>
  <button type="button" class="primary" data-copy="${id}">Скопировать</button>`;

function landingPage() {
  return layout({
    title: 'Вход',
    body: html`
      <h1>Доступ только по приглашению</h1>
      <p>Откройте ссылку-приглашение или свою личную ссылку, которую вам прислали.</p>
      <p class="muted">Потеряли личную ссылку? Попросите у админа новую — ключи на ваших устройствах продолжат работать.</p>`
  });
}

function invitePage({ token, member }) {
  return layout({
    title: 'Приглашение',
    body: html`
      <h1>Приглашение в Nomad VPN</h1>
      <p>Вам выдан код участника <b>${member.code}</b>. Имя и контакты не нужны.</p>
      <p>После нажатия кнопки вы получите личную ссылку. По ней вы сами добавляете устройства и забираете ключи для приложения AmneziaVPN.</p>
      <form method="post" action="/i/${token}">
        <button type="submit" class="primary">Получить доступ</button>
      </form>
      <p class="muted">Приглашение одноразовое: после нажатия эта ссылка перестанет работать.</p>`
  });
}

function personalLinkPage({ member, personalUrl, expiresAt, rotated }) {
  return layout({
    title: 'Личная ссылка',
    member,
    body: html`
      <h1>${rotated ? 'Новая личная ссылка' : 'Доступ получен'}</h1>
      ${rotated ? html`<p>Прежняя ссылка больше не работает.</p>` : ''}
      <p>Сохраните личную ссылку в закладках или заметках. Она действует до ${formatMsk(expiresAt)}. Никому её не пересылайте.</p>
      ${member.role === 'admin' ? html`<p>Для следующего входа и подтверждения действий понадобится одноразовый код.</p>` : ''}
      ${copyField('personal-link', personalUrl, 2)}
      <p><a class="button" href="/">Открыть кабинет</a></p>`
  });
}

// Ярлык портала на экране «Домой». Кнопка открывает системное окно установки там, где браузер
// его предлагает (Chrome на Android); на iPhone и в других браузерах сайт сам ярлык не создаст —
// кнопка раскрывает инструкцию. В открытом с ярлыка портале раздел скрывается (static/app.js).
function homeScreenSection() {
  return html`
      <section data-install-section>
        <h2>Ярлык на экране «Домой»</h2>
        <p class="muted">Ярлык работает, пока действует личная ссылка. После замены ссылки добавьте ярлык заново.</p>
        <button type="button" class="primary" data-install>Добавить на экран «Домой»</button>
        <details id="install-help">
          <summary>Как добавить вручную</summary>
          <p><b>iPhone и iPad</b> — в Safari:</p>
          <ol>
            <li>Нажмите «Поделиться» — квадрат со стрелкой вверх. В новых версиях iOS он может прятаться в меню «•••».</li>
            <li>Пролистайте список и выберите «На экран „Домой“».</li>
            <li>Нажмите «Добавить».</li>
          </ol>
          <p><b>Android</b> — в Chrome, Яндекс Браузере и других:</p>
          <ol>
            <li>Откройте меню браузера — «⋮» (три точки).</li>
            <li>Выберите «Добавить на главный экран», «Установить приложение» или «Добавить ярлык» — название зависит от браузера.</li>
            <li>Подтвердите добавление.</li>
          </ol>
        </details>
      </section>`;
}

// Название устройства в списках: номер, платформа и метка, если ключ выдан из админки
const deviceName = (device) =>
  html`№${device.number} · ${PLATFORMS[device.platform]}${device.label ? html` · «${device.label}»` : ''}`;

// Срок ключа покупателя (его места): «оплачен до …» или «срок закончился …»
const slotTerm = (device, nowMs) =>
  device.slot_until === null || device.slot_until === undefined
    ? ''
    : device.slot_until > nowMs ? `оплачен до ${formatMsk(device.slot_until)}` : `срок закончился ${formatMsk(device.slot_until)}`;

// Лимит устройств — только для участников: админ выдаёт ключи и за других
const deviceCount = (member, count) =>
  member.role === 'admin' ? `${count}` : `${count} из ${member.device_limit}`;

// Поля «платформа» и «протокол» — общие для кабинета и админки
function deviceFields(protocols) {
  return html`
        <label>Платформа
          <select name="platform" required>
            ${Object.entries(PLATFORMS).map(([value, label]) => html`<option value="${value}">${label}</option>`)}
          </select>
        </label>
        ${protocols.length > 1
          ? html`<label>Протокол
          <select name="protocol">
            ${protocols.map((p, i) => html`<option value="${p}">${PROTOCOLS[p]}${i === 0 ? ' — основной' : ' — если основной не подключается'}</option>`)}
          </select>
        </label>`
          : html`<input type="hidden" name="protocol" value="${protocols[0]}">`}`;
}

// slots — места покупателя (у семьи и админа null): у каждого ключа свой срок
function cabinetPage({ member, devices, statuses, protocols, traffic = null, slots = null, nowMs }) {
  const freeSlots = (slots ?? []).filter((slot) => !slot.device_id && slot.until > nowMs);
  const full = slots ? !freeSlots.length : member.role !== 'admin' && devices.length >= member.device_limit;
  return layout({
    title: 'Кабинет',
    member,
    section: 'cabinet',
    body: html`
      <h1>Мои устройства</h1>
      ${member.status !== 'paused'
        ? ''
        : member.pause_reason === 'traffic'
          ? html`<p class="warning">Трафик за ${CYCLE_DAYS} дней исчерпан — ключи не работают до ${member.traffic_paused ? shortDate(periodEnd(member.traffic_paused)) : 'конца периода'} (00:00 МСК), потом включатся сами.</p>`
          : member.pause_reason === 'expired'
            ? html`<p class="warning">Срок доступа закончился. Ключи сейчас не работают — продлите доступ в боте.</p>`
            : html`<p class="warning">Доступ приостановлен админом. Ключи сейчас не работают.</p>`}
      ${devices.length
        ? html`<ul class="devices">${devices.map((device) => html`
          <li>
            <div>
              <b>${deviceName(device)}</b>
              <span class="muted">${PROTOCOLS[device.protocol]} · с ${formatDate(device.created_at)}</span>
              <span class="status">${[slotTerm(device, nowMs), deviceStatus(device, statuses?.get(device.client_id), nowMs, { monthly: Boolean(traffic) }), traffic ? `за ${CYCLE_DAYS} дней ${formatBytes(traffic.devices.get(device.id) ?? 0)}` : ''].filter(Boolean).join(' · ')}</span>
            </div>
            <div class="actions">
              ${device.key_enc ? html`<a class="button" href="/devices/${device.id}">Показать ключ</a>` : html`<span class="muted">ключ создаётся…</span>`}
              <form method="post" action="/devices/${device.id}/revoke" data-confirm="Отозвать ключ устройства №${device.number}? VPN на нём перестанет работать.">
                <button type="submit">Отозвать</button>
              </form>
            </div>
          </li>`)}</ul>`
        : html`<p>Устройств пока нет.</p>`}
      <p class="muted">Устройств: ${deviceCount(member, devices.length)}.${traffic ? ` ${trafficText(traffic).replace(/^т/, 'Т')}.` : ''}</p>
      ${slots ? html`<p class="muted">У каждого ключа свой срок, продлить — в боте.${freeSlots.length ? ` Свободных оплаченных мест: ${freeSlots.length} (${freeSlots.map((slot) => `до ${formatMsk(slot.until)}`).join(', ')}).` : ''}</p>` : ''}

      ${member.status !== 'active'
        ? ''
        : full
          ? slots
            ? html`<p>Свободных оплаченных мест нет. Отзовите ненужное устройство или купите ещё одно в боте.</p>`
            : html`<p>Лимит устройств исчерпан. Отзовите ненужное устройство или попросите админа увеличить лимит.</p>`
          : html`
      <h2>Новое устройство</h2>
      <form method="post" action="/devices" class="stack">
        ${deviceFields(protocols)}
        <button type="submit" class="primary">Получить ключ</button>
      </form>`}

      ${hasShortcut(member) ? homeScreenSection() : ''}

      <h2>Личная ссылка</h2>
      <p class="muted">Если кто-то мог увидеть вашу личную ссылку, выпустите новую — старая перестанет работать.</p>
      <form method="post" action="/link" data-confirm="Выпустить новую личную ссылку? Старая перестанет работать на всех устройствах.">
        <button type="submit">Выпустить новую ссылку</button>
      </form>`
  });
}

// apps — ссылки на приложение для этой платформы (apps.js); нет — общая страница загрузки
function instructions(platform, appDownloadUrl, apps = null) {
  const link = (l) => html`<a href="${l.url}" target="_blank" rel="noreferrer noopener">${l.text}</a>`;
  const install = apps
    ? html`<li>Установите приложение: ${apps.links.map((l, i) => html`${i ? ' · ' : ''}${link(l)}`)}. ${apps.note}</li>`
    : html`<li>Установите приложение AmneziaVPN: <a href="${appDownloadUrl}" target="_blank" rel="noreferrer noopener">страница загрузки</a>.</li>`;
  const paste = html`<li>Откройте AmneziaVPN, нажмите «+» (добавить сервер) и вставьте ключ — или отсканируйте QR-код ниже с экрана другого устройства. Если кодов несколько, сканируйте их по очереди.</li>`;
  const connect = html`<li>Нажмите «Подключиться». Если VPN вдруг перестал работать — выключите и включите его: адрес сервера мог смениться.</li>`;
  if (platform === 'androidtv') {
    return html`<ol>${install}<li>Передайте ключ на телевизор: откройте эту страницу в браузере телевизора или перешлите ключ себе в заметки.</li>${paste}${connect}</ol>`;
  }
  return html`<ol>${install}<li>Нажмите «Скопировать» под ключом.</li>${paste}${connect}</ol>`;
}

function devicePage({ member, device, key, qrCodes, appDownloadUrl, apps = null }) {
  // ключ с меткой админ выдал из админки — туда и возвращаемся
  const fromAdmin = Boolean(device.label) && member.role === 'admin';
  return layout({
    title: `Устройство №${device.number}`,
    member,
    section: fromAdmin ? 'admin' : 'cabinet',
    body: html`
      <p>${fromAdmin ? html`<a href="/admin#issue">← Админка</a>` : html`<a href="/">← Мои устройства</a>`}</p>
      <h1>${deviceName(device)}</h1>
      <p class="muted">${PROTOCOLS[device.protocol]}. ${device.label
        ? 'Передайте ключ лично: скопируйте его или дайте отсканировать QR-код с экрана. Ключ хранится у вас — его можно показать снова или отозвать.'
        : 'Ключ только для этого устройства — не пересылайте его другим людям.'}</p>
      ${instructions(device.platform, appDownloadUrl, apps)}
      <h2>Ключ</h2>
      ${copyField('vpn-key', key, 6)}
      ${qrCodes.length
        ? html`<h2>QR-код${qrCodes.length > 1 ? 'ы' : ''}</h2>
      <div class="qr">${qrCodes.map((src, i) => html`<figure><img src="${src}" alt="QR-код ${i + 1} из ${qrCodes.length}">${qrCodes.length > 1 ? html`<figcaption>${i + 1} из ${qrCodes.length}</figcaption>` : ''}</figure>`)}</div>`
        : ''}
      ${fromAdmin ? html`<p class="actions"><a class="button primary" href="/admin#issue">Выдать ещё ключ</a><a class="button" href="/">Мои устройства</a></p>` : ''}`
  });
}

const STATUS_LABELS = { invited: 'приглашён', active: 'активен', paused: 'на паузе' };

// «трафик с 15.11: 1,2 ГБ из 50 ГБ»; usage — { used, limit, start, end, exempt } (traffic.js)
function trafficText(usage) {
  if (!usage) return '';
  const limit = usage.limit ? ` из ${formatBytes(usage.limit)}` : '';
  return `трафик с ${shortDate(usage.start)}: ${formatBytes(usage.used)}${limit}${usage.limit && usage.exempt ? ` (лимит снят до ${shortDate(usage.end)})` : ''}`;
}

// Общий лимит трафика: форма в админке
function trafficSection(traffic) {
  if (!traffic) return '';
  const gb = traffic.settings.limitGb;
  return html`
      <h2 id="traffic">Трафик</h2>
      <p class="muted">Трафик участника — по всем его ключам (и отозванным) за период в ${CYCLE_DAYS} дней; периоды идут подряд, общие для всех, новый начинается в 00:00 по Москве. Портал снимает показания сервера VPN раз в 5 минут и копит их сам, поэтому перезапуск сервера счёт не сбрасывает. Исчерпал лимит — ключи на паузе до конца периода (участник из бота получит сообщение, на 80% — предупреждение). Админов лимит не касается. Свой лимит участника — поле «Лимит ГБ» в его строке выше: пусто — общий, 0 — без лимита.</p>
      <p>Текущий период: <b>${shortDate(traffic.period.start)} — ${shortDate(traffic.period.end - 1)}</b>, новый — ${shortDate(traffic.period.end)} в 00:00 МСК.</p>
      <p>Лимит: ${gb > 0 ? html`<b>${String(gb).replace('.', ',')} ГБ</b> за ${CYCLE_DAYS} дней на участника` : 'без лимита'}.</p>
      <form method="post" action="/admin/traffic" class="inline">
        <label>Лимит, ГБ за ${CYCLE_DAYS} дней <input type="text" inputmode="decimal" name="limit_gb" value="${String(gb)}" size="6" aria-label="Лимит трафика, ГБ за ${CYCLE_DAYS} дней"></label>
        <button type="submit">Сохранить</button>
      </form>
      <p class="muted">0 — без лимита.</p>`;
}

// Итог «Выключить всех» / «Включить всех»
function bulkNotice(notice) {
  if (!notice?.bulk) return '';
  const done = Number(notice.done) || 0;
  const skipped = Number(notice.skipped) || 0;
  const failed = Number(notice.failed) || 0;
  const what = notice.bulk === 'pause' ? 'Выключено' : 'Включено';
  return html`<p class="notice">${what} участников: ${done}${skipped ? `, не включены (срок закончился или лимит трафика): ${skipped}` : ''}${failed ? `, не вышло: ${failed} — подробности в Telegram` : ''}.</p>`;
}

const EVENT_LABELS = {
  member_created: 'новый участник',
  invite_activated: 'приглашение открыто',
  relink: 'новое приглашение',
  link_rotated: 'новая личная ссылка',
  device_added: 'выдан ключ',
  device_failed: 'ключ не выдан',
  device_revoked: 'ключ отозван',
  pending_cleaned: 'удалён брошенный ключ',
  member_paused: 'пауза',
  member_resumed: 'возобновлён',
  keys_repaired: 'ключи AmneziaWG исправлены',
  key_address_skipped: 'новому ключу дан другой адрес (прежний — у ключа на паузе)',
  all_paused: 'выключены все',
  all_resumed: 'включены все',
  traffic_paused: 'пауза: лимит трафика',
  traffic_resumed: 'включён: новый период трафика',
  traffic_warned: 'предупреждён: 80% трафика',
  traffic_limit: 'лимит трафика участника',
  traffic_settings: 'общий лимит трафика',
  member_deleted: 'участник удалён',
  limit_changed: 'изменён лимит',
  telegram_linked: 'Telegram подключён',
  telegram_unlinked: 'Telegram отключён',
  ip_changed: 'IP сервера сменился, DuckDNS обновлён',
  backup_failed: 'бэкап не сделан',
  reboot_requested: 'перезагрузка сервера по команде',
  duckdns_updated: 'DuckDNS направлен на этот сервер',
  shop_opened: 'продажа открыта',
  shop_closed: 'продажа закрыта',
  shop_catalog: 'изменены тарифы',
  shop_settings: 'изменены настройки продаж',
  order_created: 'новый заказ',
  order_paid: 'заказ оплачен',
  order_cancelled: 'заказ отменён',
  trial_started: 'пробный доступ',
  gift: 'добавлены дни',
  access_expired: 'срок доступа закончился',
  reminder_sent: 'напоминание о конце срока',
  access_deleted: 'ключи удалены: доступ не продлён',
  payment_failed: 'ЮKassa не создала платёж',
  payment_mismatch: 'платёж ЮKassa не сходится с заказом',
  order_refunded: 'возврат денег',
  promo_settings: 'изменена реклама в боте',
  referral_settings: 'изменена реферальная программа',
  referral_joined: 'пришёл друг по ссылке приглашения',
  referral_reward: 'скидка за приглашённого друга',
  referral_revoked: 'скидка за друга снята: возврат',
  referral_cut: 'срок убавлен: друг вернул деньги, скидка уже потрачена'
};

// Сроки мест покупателя: «№1 до 18.12.2026 00:00 МСК · №2 закончился … · место до …»
const slotsSummary = (slots, nowMs) =>
  slots.map((slot) => `${slot.number ? `№${slot.number}` : 'место'} ${slot.until > nowMs ? `до ${formatMsk(slot.until)}` : `закончился ${formatMsk(slot.until)}`}`).join(' · ');

function memberState(member, nowMs = Date.now()) {
  if (member.status === 'paused' && member.pause_reason === 'traffic') {
    const end = periodEnd(member.traffic_paused);
    return `на паузе: исчерпан лимит трафика, включится ${end ? shortDate(end) : 'с новым периодом'}`;
  }
  if (member.role === 'client' && member.slots?.length) {
    const state = member.status === 'paused' ? 'на паузе' : 'покупатель';
    return `${state}: ${slotsSummary(member.slots, nowMs)}${member.hasAccess ? '' : ', кабинет не открыт'}`;
  }
  if (member.role === 'client' && member.paid_until) {
    // пауза при оплаченном сроке — пауза админа, а не конец срока
    const ended = member.paid_until <= nowMs;
    const state = member.status === 'paused' ? (ended ? 'срок закончился' : 'на паузе, оплачено') : 'покупатель';
    return `${state} до ${formatMsk(member.paid_until)}${member.hasAccess ? '' : ', кабинет не открыт'}`;
  }
  if (member.status === 'invited') {
    return member.inviteExpiresAt ? `приглашение до ${formatDate(member.inviteExpiresAt)}` : 'приглашение истекло';
  }
  if (member.inviteExpiresAt) return `${STATUS_LABELS[member.status]}, выдано новое приглашение`;
  if (!member.hasAccess) return `${STATUS_LABELS[member.status]}, личной ссылки нет`;
  return STATUS_LABELS[member.status];
}

// Бот админа: подключение чата, проверка, отключение
function telegramSection(telegram, notice) {
  const bot = telegram.username ? html`<b>@${telegram.username}</b>` : 'Бот';
  const test = html`<form method="post" action="/admin/telegram/test"><button type="submit">Проверить</button></form>`;
  let body;
  if (!telegram.configured) {
    body = html`<p class="muted">Бот не настроен. Создайте бота у @BotFather, впишите его токен в TELEGRAM_BOT_TOKEN в .env и перезапустите портал: docker compose up -d.</p>`;
  } else if (telegram.fixedChat) {
    body = html`<p>${bot}: уведомления идут в чат из .env (TELEGRAM_CHAT_ID).</p><div class="actions">${test}</div>`;
  } else if (telegram.linked) {
    body = html`
      <p>${bot} подключён: уведомления и команды — в вашем чате с ним.</p>
      <div class="actions">
        ${test}
        <form method="post" action="/admin/telegram/unlink" data-confirm="Отключить бота? Уведомления перестанут приходить.">
          <button type="submit" class="danger">Отключить</button>
        </form>
      </div>`;
  } else {
    body = html`
      <p>${bot} ещё не подключён. Нажмите кнопку, откройте ссылку на телефоне с Telegram и нажмите «Запустить».</p>
      <form method="post" action="/admin/telegram/link"><button type="submit" class="primary">Подключить Telegram</button></form>`;
  }
  return html`
      <h2 id="telegram">Telegram</h2>
      ${notice?.telegram === 'sent' ? html`<p class="notice">Проверочное сообщение отправлено.</p>` : ''}
      ${telegram.error ? html`<p class="warning">${telegram.error}</p>` : ''}
      ${body}
      ${telegram.chatId ? html`<p class="muted">id чата: <b>${telegram.chatId}</b> — понадобится для проверки доступности (README, шаг 9).</p>` : ''}`;
}

// Сторож IP: куда ведут имена DuckDNS и что он делает
function duckdnsSection(watchdog, monitorSeenAt, nowMs) {
  let body;
  if (watchdog.state === 'off') {
    body = html`<p class="muted">${watchdog.message
      ? `Сторож выключен: ${watchdog.message}.`
      : 'Сторож не настроен: при смене IP запись DuckDNS придётся обновлять вручную. Чтобы включить, впишите DUCKDNS_TOKEN в .env (README, шаг 7).'}</p>`;
  } else if (watchdog.state === 'starting') {
    body = html`<p class="muted">Первая проверка ещё идёт — обновите страницу через минуту.</p>`;
  } else {
    const names = watchdog.names.filter((host) => watchdog.records?.[host]);
    body = html`
      ${watchdog.ip ? html`<p>IP сервера: <b>${watchdog.ip}</b></p>` : ''}
      ${names.length
        ? html`<ul class="devices compact">${names.map((host) => {
          const found = watchdog.records[host];
          const ok = found.length === 1 && found[0] === watchdog.ip;
          return html`<li>${host} → ${found.length ? found.join(', ') : 'никуда'} <span class="status">${ok ? 'ведёт сюда' : 'не сюда'}</span></li>`;
        })}</ul>`
        : ''}
      ${watchdog.state === 'ok' ? html`<p class="muted">Всё в порядке. Если IP сменится, сторож за минуту-две обновит запись сам.</p>` : ''}
      ${watchdog.state === 'waiting' ? html`<p class="notice">Запись DuckDNS обновлена. DNS-серверы подхватят её в течение нескольких минут.</p>` : ''}
      ${watchdog.state === 'error' ? html`<p class="warning">${watchdog.message}</p>` : ''}
      ${watchdog.state === 'foreign'
        ? html`
      <p class="warning">Имя ведёт не на этот сервер, поэтому сторож его не трогает. Так бывает после переезда: имя уже направлено на другой сервер. Если основной сервер теперь этот, направьте имя сюда. Старый сервер при этом выключите — иначе бот будет работать на двух серверах сразу.</p>
      <form method="post" action="/admin/duckdns/takeover" data-confirm="Направить имена DuckDNS на этот сервер (${watchdog.ip})?">
        <button type="submit" class="primary">Направить DuckDNS сюда</button>
      </form>`
        : ''}
      ${watchdog.checkedAt ? html`<p class="muted">Проверено: ${formatAgo(watchdog.checkedAt / 1000, nowMs)}.</p>` : ''}`;
  }
  const monitor = monitorSeenAt
    ? html`<p class="muted">Внешняя проверка доступности (GitHub, раз в 15 минут): последняя — ${formatAgo(monitorSeenAt / 1000, nowMs)}.</p>`
    : html`<p class="muted">Внешняя проверка доступности ещё не приходила. Без неё о падении сервера никто не сообщит: настройка — README, шаг 9.</p>`;
  return html`
      <h2 id="duckdns">Адрес сервера</h2>
      ${body}
      ${monitor}`;
}

// Бэкап: настроен ли, когда был последний, кнопка «сейчас»
function backupSection(backup, notice, nowMs) {
  let body;
  if (!backup.configured) {
    body = backup.problem
      ? html`<p class="warning">${backup.problem}</p>`
      : html`<p class="muted">Бэкап не настроен. Без него при потере сервера ключи у всей семьи придётся выдавать заново. Настройка — README, шаг 10.</p>`;
  } else {
    body = html`
      <p>Раз в сутки бот присылает в Telegram зашифрованный бэкап: ключи сервера VPN, базу портала и настройки. Расшифровать его можно только вашим закрытым ключом age (открытый: ${backup.key}).</p>
      ${notice?.backup === 'sent' ? html`<p class="notice">Бэкап отправлен в Telegram.</p>` : ''}
      ${backup.error ? html`<p class="warning">Последняя попытка не удалась: ${backup.error}</p>` : ''}
      <p class="muted">${backup.lastAt
        ? `Последний бэкап: ${formatAgo(backup.lastAt / 1000, nowMs)}, ${formatBytes(backup.lastSize ?? 0)}.`
        : 'Бэкапов ещё не было: первый придёт в течение 10 минут после запуска.'}</p>
      <form method="post" action="/admin/backup"><button type="submit">Сделать бэкап сейчас</button></form>`;
  }
  return html`
      <h2 id="backup">Бэкап</h2>
      ${body}`;
}

// Перезагрузка сервера по кнопке — если на сервере стоит служба (scripts/install-reboot.sh)
function rebootSection(available) {
  return html`
      <h2 id="reboot">Перезагрузка сервера</h2>
      ${available
        ? html`
      <p class="muted">Если что-то подглючивает. VPN у всех пропадёт на 1–2 минуты и подключится сам. Когда сервер вернётся, бот напишет «🟢 Сервер перезагружен». Если сервер завис намертво, кнопка не поможет — перезагрузите его в личном кабинете хостинга.</p>
      <form method="post" action="/admin/reboot" data-confirm="Перезагрузить сервер? VPN у всех пропадёт на 1–2 минуты.">
        <button type="submit" class="danger">Перезагрузить сервер</button>
      </form>`
        : html`<p class="muted">Не настроена: один раз выполните на сервере под root <b>bash /home/deploy/family-vpn/scripts/install-reboot.sh</b> (README, «Перезагрузка из бота и админки»).</p>`}`;
}

function adminPage({ admin, members, statuses, foreign, statusError, ipHosts, events, protocols, defaultDeviceLimit, telegram, watchdog, monitorSeenAt, backup, rebootAvailable, traffic = null, notice, nowMs }) {
  return layout({
    title: 'Админка',
    member: admin,
    section: 'admin',
    body: html`
      <h1>Админка</h1>
      <p><a class="button" href="/">← Выйти из админки</a></p>
      ${statusError ? html`<p class="warning">Нет связи с amnezia-api: ${statusError}</p>` : ''}
      ${ipHosts.length ? html`<p class="warning">Ключи собраны с IP-адресом (${ipHosts.join(', ')}), а не с именем DuckDNS: при смене IP они перестанут работать. Проверьте VPN_HOST в .env.</p>` : ''}

      <h2>Новый участник</h2>
      <form method="post" action="/admin/invites" class="inline">
        <label>Устройств <input type="number" name="devices" min="1" max="20" value="${defaultDeviceLimit}"></label>
        <label>Роль
          <select name="role"><option value="member">участник</option><option value="admin">админ</option></select>
        </label>
        <button type="submit" class="primary">Создать приглашение</button>
      </form>

      <h2 id="issue">Выдать ключ</h2>
      <p class="muted">Для тех, кому неудобно заходить на портал самим. Ключ сохранится у вас в «Моих устройствах»: его можно показать снова или отозвать. Метка видна только вам — на сервер VPN и в Telegram она не уходит. Имена писать не обязательно, хватит условного обозначения.</p>
      <form method="post" action="/admin/devices" class="stack">
        <label>Метка
          <input type="text" name="label" maxlength="40" placeholder="например, кухня-планшет">
        </label>
        ${deviceFields(protocols)}
        <button type="submit" class="primary">Выдать ключ</button>
      </form>

      <h2 id="members">Участники</h2>
      <p class="muted">Кому выдан какой код, портал не знает — это знаете только вы. Протоколы: ${protocols.map((p) => PROTOCOLS[p]).join(', ')}.</p>
      ${bulkNotice(notice)}
      <div class="actions">
        <form method="post" action="/admin/members/all/pause" data-confirm="Выключить всех участников? Их ключи встанут на паузу (админов это не касается).">
          <button type="submit">Выключить всех</button>
        </form>
        <form method="post" action="/admin/members/all/resume" data-confirm="Включить всех, кого выключил админ? Покупатели с закончившимся сроком и исчерпавшие лимит трафика останутся выключены.">
          <button type="submit">Включить всех</button>
        </form>
      </div>
      <ul class="members">${members.map((member) => {
        const usage = traffic?.members.get(member.id);
        return html`
        <li>
          <div class="member-head">
            <b>${member.code}</b>${member.role === 'admin' ? ' · админ' : ''}
            <span class="muted">${memberState(member, nowMs)} · устройств ${deviceCount(member, member.devices.length)}${usage ? ` · ${trafficText(usage)}` : ''}</span>
          </div>
          ${member.devices.length
            ? html`<details class="keys">
            <summary>Ключи (${member.devices.length})</summary>
            <ul class="devices compact">${member.devices.map((device) => html`
              <li>${deviceName(device)} · ${PROTOCOLS[device.protocol]} <span class="status">${[slotTerm(device, nowMs), deviceStatus(device, statuses?.get(device.client_id), nowMs, { monthly: Boolean(traffic) }), traffic ? `за ${CYCLE_DAYS} дней ${formatBytes(traffic.devices.get(device.id) ?? 0)}` : ''].filter(Boolean).join(' · ')}</span></li>`)}</ul>
          </details>`
            : html`<p class="muted">Ключей нет.</p>`}
          <div class="actions">
            <form method="post" action="/admin/members/${member.id}/relink" data-confirm="Выдать ${member.code} новое приглашение? Прежняя личная ссылка перестанет работать.">
              <button type="submit">Новая ссылка</button>
            </form>
            ${member.role === 'admin'
              ? ''
              : html`
            ${member.role === 'client'
              ? ''
              : html`<form method="post" action="/admin/members/${member.id}/limit" class="inline">
              <input type="number" name="devices" min="1" max="20" value="${member.device_limit}" aria-label="Лимит устройств">
              <button type="submit">Лимит</button>
            </form>`}
            ${traffic
              ? html`<form method="post" action="/admin/members/${member.id}/traffic" class="inline">
              <input type="text" inputmode="decimal" name="limit_gb" size="5" value="${member.traffic_limit_gb ?? ''}" placeholder="общий" aria-label="Лимит трафика, ГБ за ${CYCLE_DAYS} дней (пусто — общий, 0 — без лимита)">
              <button type="submit">Лимит ГБ</button>
            </form>`
              : ''}
            ${member.status === 'paused'
              ? html`<form method="post" action="/admin/members/${member.id}/resume"${member.pause_reason === 'traffic' ? html` data-confirm="${member.code} исчерпал лимит трафика. Включить? До конца периода трафика лимит для него не будет действовать."` : ''}><button type="submit">Возобновить</button></form>`
              : html`<form method="post" action="/admin/members/${member.id}/pause"><button type="submit">Пауза</button></form>`}
            <form method="post" action="/admin/members/${member.id}/delete" data-confirm="Удалить ${member.code} и отозвать все его ключи?">
              <button type="submit" class="danger">Удалить</button>
            </form>`}
          </div>
        </li>`;
      })}</ul>
      ${trafficSection(traffic)}

      ${foreign
        ? html`
      <h2>Ключи вне портала</h2>
      <p class="muted">Всего ключей на сервере: ${statuses.size}: через портал — ${statuses.size - foreign.length}, вне портала — ${foreign.length}. Вне портала — ключи из приложения Amnezia: выданные вручную и подключение самого приложения. Портал ими не управляет: пауза и отзыв — в приложении Amnezia (настройки сервера → пользователи).</p>
      ${foreign.length
        ? html`<ul class="devices compact">${foreign.map((peer) => html`
        <li><b>${peer.name || 'без имени'}</b> · ${PROTOCOLS[peer.protocol] ?? peer.protocol} <span class="status">${deviceStatus(peer, peer, nowMs)}</span></li>`)}</ul>`
        : html`<p>Таких ключей нет.</p>`}`
        : ''}
      ${duckdnsSection(watchdog, monitorSeenAt, nowMs)}
      ${backupSection(backup, notice, nowMs)}
      ${rebootSection(rebootAvailable)}
      ${telegramSection(telegram, notice)}

      <h2>Журнал</h2>
      <ul class="events">${events.map((event) => html`
        <li><span class="muted">${formatDate(event.at)} ${pad(new Date(event.at).getUTCHours())}:${pad(new Date(event.at).getUTCMinutes())} UTC</span> ${EVENT_LABELS[event.type] ?? event.type}${event.member_code ? html` · <b>${event.member_code}</b>` : ''}${event.details ? html` · ${event.details}` : ''}</li>`)}</ul>`
  });
}

function inviteCreatedPage({ member, admin, inviteUrl, relinked }) {
  return layout({
    title: 'Приглашение',
    member: admin,
    section: 'admin',
    body: html`
      <p><a href="/admin">← Админка</a></p>
      <h1>${relinked ? 'Новое приглашение' : 'Приглашение создано'}: <b>${member.code}</b></h1>
      <p>Передайте ссылку лично. Она одноразовая и действует 3 дня. Запомните, кому выдан код ${member.code}: в портале это нигде не записано.</p>
      ${copyField('invite-link', inviteUrl, 2)}`
  });
}

function telegramLinkPage({ admin, url, expiresAt }) {
  const until = new Date(expiresAt);
  return layout({
    title: 'Подключение Telegram',
    member: admin,
    section: 'admin',
    body: html`
      <p><a href="/admin#telegram">← Админка</a></p>
      <h1>Подключение Telegram</h1>
      <ol>
        <li>Откройте ссылку на устройстве, где установлен Telegram.</li>
        <li>В чате с ботом нажмите «Запустить» (Start).</li>
        <li>Бот ответит «Бот подключён» — готово.</li>
      </ol>
      <p><a class="button primary" href="${url}">Открыть Telegram</a></p>
      <p class="muted">Ссылка одноразовая и действует 10 минут (до ${pad(until.getUTCHours())}:${pad(until.getUTCMinutes())} UTC). Не пересылайте её: кто подключит бота, тот сможет приглашать людей.</p>
      ${copyField('telegram-link', url, 2)}`
  });
}

function adminConfirmPage({ member, sent, message, canSend }) {
  return layout({
    title: 'Подтверждение входа',
    member,
    body: html`
      <h1>Подтвердите вход администратора</h1>
      ${message ? html`<p class="warning" role="alert">${message}</p>` : ''}
      ${sent ? html`<p class="notice">Код отправлен в личный чат администратора. Он действует 5 минут.</p>` : ''}
      ${canSend ? html`<form method="post" action="/admin/confirm/send">
        <button type="submit">Отправить код в Telegram</button>
      </form>` : ''}
      <form method="post" action="/admin/confirm" class="stack">
        <label>Одноразовый код
          <input name="code" autocomplete="one-time-code" spellcheck="false" maxlength="43" required>
        </label>
        <button type="submit" class="primary">Подтвердить вход</button>
      </form>
      <p class="muted">Код также можно получить на сервере командой <code>node src/cli.js admin-code ${member.code}</code> в контейнере портала.</p>`
  });
}

function rebootPage({ admin }) {
  return layout({
    title: 'Перезагрузка',
    member: admin,
    section: 'admin',
    body: html`
      <h1>Сервер перезагружается</h1>
      <p>Через несколько секунд сервер выключится и загрузится снова. VPN у всех пропадёт на 1–2 минуты и подключится сам.</p>
      <p>Когда сервер вернётся, бот напишет «🟢 Сервер перезагружен». Тогда можно открыть <a href="/admin">админку</a> снова.</p>`
  });
}

const orderLine = (order) => {
  const period = parsePeriodKey(order.period);
  const discount = order.discount_percent ? ` (скидка ${order.discount_percent}%${order.discount_kind === 'invitee' ? ' приглашённому' : ' за друга'})` : '';
  return html`№${order.id} · ${periodLabel(period)}, ${devicesLabel(order.devices)} · ${order.kind === 'trial' ? 'пробный' : formatRub(order.amount)}${discount}`;
};

// Что будет со скидкой пригласившего при полном возврате за заказ друга — для окна подтверждения
function referralRefundNote(referral) {
  if (!referral) return '';
  if (referral.used && referral.cutDays) return ` Этот покупатель пришёл по приглашению ${referral.code}, и тот уже купил со скидкой ${referral.percent}%: его срок убавится на ${referral.cutDays} дн. (галка «не убавлять» — простить).`;
  if (referral.termReview) return ` Срок заказа со скидкой у ${referral.code} требует сверки.`;
  return ` Скидка ${referral.percent}% у пригласившего ${referral.code} за этого друга будет снята${referral.pendingOrder ? `, его заказ №${referral.pendingOrder} со скидкой отменится` : ''}.`;
}

const ORDER_STATUS = { paid: 'оплачен', cancelled: 'отменён' };
const PAYMENT_REVIEW = {
  amount: 'сумма или валюта не совпадает',
  buyer: 'оплата подтверждена, требуется найти покупателя',
  capacity: 'оплата подтверждена, свободных мест нет',
  creation: 'создание платежа не подтверждено',
  identity: 'платёж не соответствует заказу',
  overdue: 'сверка длится больше семи дней',
  status: 'ответ ЮKassa содержит противоречивый статус'
};
const REFUND_STATUS = {
  creating: 'ожидается ответ на запрос',
  pending: 'ЮKassa обрабатывает возврат',
  review: 'требуется сверка',
  succeeded: 'возврат подтверждён',
  canceled: 'возврат отклонён'
};

// Как принимаются деньги: ЮKassa (с адресом для HTTP-уведомлений) или вручную
function paymentsBlock(payments) {
  if (payments.provider !== 'yookassa') {
    return html`<p class="muted">Оплата: вручную — по «Как оплатить», заказ подтверждаете вы. Чтобы бот принимал оплату сам, подключите ЮKassa: README, «Оплата через ЮKassa».</p>`;
  }
  return html`
      <p>💳 Оплата: <b>ЮKassa${payments.test ? ', тестовый магазин' : ''}</b>. Покупатель платит по кнопке в боте, доступ выдаётся сам, вам приходит «✅ Заказ … оплачен».</p>
      ${payments.test ? html`<p class="warning">Тестовый магазин: настоящие деньги не списываются. Для продаж впишите в .env ключи боевого магазина.</p>` : ''}
      <p class="muted">Адрес для HTTP-уведомлений (ЮKassa → Интеграция → HTTP-уведомления, события payment.succeeded, payment.canceled и refund.succeeded): <b>${payments.notifyUrl}</b>. Портал также проверяет платежи и возвраты по расписанию.</p>`;
}
const ORDER_METHOD = { manual: 'подтверждён вручную', trial: 'пробный период', yookassa: 'оплачен через ЮKassa' };

// Продажи: открыть или закрыть, тарифы и цены, пробный период, места, как оплатить, заказы
function shopPage({ admin, shop, notice, nowMs }) {
  const rows = [...shop.periods];
  while (rows.length < Math.min(MAX_PERIODS, shop.periods.length + 2)) rows.push({ count: '', unit: 'month', prices: [null, null, null, null] });
  const saved = notice?.saved ? html`<p class="notice">Сохранено.</p>` : notice?.refunded ? html`<p class="notice">Возврат сделан, покупателю отправлено сообщение.</p>` : notice?.refund_pending ? html`<p class="notice">Запрос возврата сохранён. Состояние операции показано в разделе «Возвраты».</p>` : '';
  const refundOrders = new Set(shop.refundsInProgress.map((refund) => refund.order_id));
  const refunds = [...shop.refundsInProgress, ...shop.recentRefunds];
  const r = shop.report;
  return layout({
    title: 'Продажи',
    member: admin,
    section: 'shop',
    body: html`
      <h1>Продажи</h1>
      ${saved}
      <h2 id="state">Состояние</h2>
      ${shop.openNow
        ? html`<p>🟢 Продажа <b>открыта</b>: покупатели видят в боте «Купить».</p>
      <form method="post" action="/admin/shop/close" data-confirm="Закрыть продажу? Новые заказы оформить будет нельзя, уже купленный доступ работает."><button type="submit">Закрыть продажу</button></form>`
        : html`<p>⚪ Продажа <b>закрыта</b>${shop.whyClosed ? html`: ${shop.whyClosed}` : ''}. Покупатели видят «Продажа сейчас закрыта», купленный доступ работает.</p>
      ${shop.whyClosed ? '' : html`<form method="post" action="/admin/shop/open"><button type="submit" class="primary">Открыть продажу</button></form>`}`}
      ${paymentsBlock(shop.payments)}
      <p class="muted">Места: занято ${shop.seats.used} из ${shop.seats.total}, в резерве ${shop.seats.reserved}, свободно ${shop.seats.free}.</p>

      <h2 id="report">Отчёт за 30 дней</h2>
      <p>Оплат: <b>${r.orders}</b> на ${formatRub(r.gross)}${r.refunds.count ? html`, возвратов: ${r.refunds.count} на ${formatRub(r.refunds.sum)}` : ''}. Итого: <b>${formatRub(r.net)}</b>.</p>
      ${r.orders ? html`<p class="muted">Новых покупателей: ${r.newClients}, продлений: ${r.orders - r.newClients}. Через ЮKassa: ${r.byMethod.yookassa}, вручную: ${r.byMethod.manual}.${r.trials ? ` Пробный период: ${r.trials}, из них купили: ${r.trialsConverted}.` : ''}</p>` : ''}
      ${r.discounts?.count ? html`<p class="muted">Из них со скидкой по реферальной программе: ${r.discounts.count}, скидок на ${formatRub(r.discounts.sum)}.</p>` : ''}
      ${r.byTariff.length ? html`<ul class="devices compact">${r.byTariff.map((t) => html`<li>${t.label} <span class="status">${t.count} шт., ${formatRub(t.sum)}</span></li>`)}</ul>` : ''}
      <p class="${r.year.nearLimit ? 'warning' : 'muted'}">Доход за ${r.year.year} год: ${formatRub(r.year.sum)} из ${formatRub(r.year.limit)} — лимит дохода самозанятого за год.${r.year.nearLimit ? ' Лимит почти исчерпан: при превышении статус самозанятого теряется.' : ''} Подробнее и за другой срок — /sales ДНЕЙ в боте.</p>

      <h2 id="orders">Ждут оплаты</h2>
      ${shop.pending.length
        ? html`<ul class="members">${shop.pending.map((order) => html`
        <li>
          <div class="member-head"><b>${orderLine(order)}</b> <span class="muted">${formatMsk(order.created_at)}${order.renew ? ' · продление' : order.member_id ? ' · ещё устройства' : ' · новый покупатель'}${order.payment_open ? ' · ждёт подтверждения ЮKassa' : ''}</span></div>
          <div class="actions">
            ${order.payment_open ? '' : html`<form method="post" action="/admin/orders/${order.id}/grant" data-confirm="Деньги по заказу №${order.id} пришли? Покупатель получит доступ.">
              <button type="submit" class="primary">Оплачен — выдать доступ</button>
            </form>`}
            <form method="post" action="/admin/orders/${order.id}/cancel" data-confirm="Отменить заказ №${order.id}?">
              <button type="submit" class="danger">Отменить</button>
            </form>
          </div>
        </li>`)}</ul>`
        : html`<p class="muted">Неоплаченных заказов нет.</p>`}

      ${shop.paymentReview.length ? html`<h2 id="payment-review">Платежи на сверке</h2>
      <ul class="events">${shop.paymentReview.map((order) => html`
        <li>Заказ №${order.id} · ${formatRub(order.amount)} · ${PAYMENT_REVIEW[order.payment_review]}${order.payment_id ? html` · платёж <code>${order.payment_id}</code>` : ''}</li>
      `)}</ul>` : ''}

      ${refunds.length ? html`<h2 id="refunds">Возвраты</h2>
      <ul class="events">${refunds.map((refund) => html`
        <li>Заказ №${refund.order_id} · ${formatRub(refund.amount)} · ${REFUND_STATUS[refund.status]}${refund.reason ? html` (${refund.reason})` : ''}${refund.provider_id ? html` · операция <code>${refund.provider_id}</code>` : ''}</li>
      `)}</ul>` : ''}

      ${shop.accessReview.length ? html`<h2 id="access-review">Сроки доступа на сверке</h2>
      <p class="muted">У этих заказов история мест неполная. Сроки, которые требуют сверки, сохранены.</p>
      <ul class="events">${shop.accessReview.map((order) => html`
        <li>Заказ №${order.id}${order.code ? html` · <b>${order.code}</b>` : ''} · ID мест ${order.slots}</li>
      `)}</ul>` : ''}

      <h2 id="catalog">Тарифы и цены</h2>
      <p class="muted">Цена в рублях за весь срок. Пустая цена — такой вариант не продаётся. Чтобы убрать срок, очистите в карточке срок и все цены. Новый срок — в пустой карточке внизу. При продлении срок прибавляется к текущему.</p>
      <form method="post" action="/admin/shop/catalog" class="stack">
        ${rows.map((period, i) => html`
        <fieldset class="tariff">
          <legend>${period.count ? periodLabel(period) : 'Новый срок'}</legend>
          <div class="tariff-period">
            <label>Срок <input type="number" name="count_${i}" min="1" max="365" value="${period.count}"></label>
            <select name="unit_${i}" aria-label="Единица срока">
              <option value="month"${period.unit === 'month' ? html` selected` : ''}>месяцев</option>
              <option value="day"${period.unit === 'day' ? html` selected` : ''}>дней</option>
            </select>
          </div>
          <div class="tariff-prices">${DEVICE_OPTIONS.map((n) => html`
            <label>${devicesLabel(n)}, ₽ <input type="number" name="price_${i}_${n}" min="1" max="1000000" inputmode="numeric" value="${period.prices[n - 1] ?? ''}"></label>`)}
          </div>
        </fieldset>`)}
        <button type="submit" class="primary">Сохранить тарифы</button>
      </form>

      <h2 id="settings">Пробный период, места, оплата</h2>
      <form method="post" action="/admin/shop/settings" class="stack">
        <label class="check"><input type="checkbox" name="trial_enabled" value="1"${shop.trial.enabled ? html` checked` : ''}> Пробный период — один раз на аккаунт Telegram</label>
        <div class="inline">
          <label>Дней <input type="number" name="trial_days" min="1" max="30" value="${shop.trial.days}"></label>
          <label>Устройств <input type="number" name="trial_devices" min="1" max="4" value="${shop.trial.devices}"></label>
        </div>
        <label>Удалять ключи через, дней после конца срока, если доступ не продлили
          <input type="number" name="delete_after" min="1" max="365" value="${shop.deleteAfterDays}">
        </label>
        <p class="muted">До удаления ключи на паузе: продление включает их снова. Напоминания о конце срока бот шлёт сам — за 3 дня и за 1 день.</p>
        <label>Мест на сервере (устройств на продажу)
          <input type="number" name="seats" min="1" max="10000" value="${shop.seats.total}">
        </label>
        <label>Как оплатить — покупатель видит это после заказа${shop.payments.provider === 'yookassa' ? ' (с ЮKassa не нужно: покупатель платит по кнопке)' : ''}
          <textarea name="pay_info" rows="4" maxlength="${PAY_INFO_MAX}" placeholder="Например: перевод по СБП на номер +7…, банк …">${shop.payInfo}</textarea>
        </label>
        ${shop.payments.provider === 'yookassa'
          ? ''
          : html`<p class="muted">Номер заказа для комментария к переводу бот добавит сам. Пока ЮKassa не подключена, оплату подтверждаете вы: кнопкой выше или /grant НОМЕР в боте.</p>`}
        <button type="submit" class="primary">Сохранить</button>
      </form>

      <h2 id="promo">Реклама в боте</h2>
      <p class="muted">Строка текста и кнопка-ссылка внизу меню бота. Её видят все, кроме вас, — покупатели и семья, даже когда продажа закрыта. Посмотреть — /client в боте.</p>
      <form method="post" action="/admin/shop/promo" class="stack">
        <label class="check"><input type="checkbox" name="promo_enabled" value="1"${shop.promo.enabled ? html` checked` : ''}> Показывать рекламу</label>
        <label>Текст под меню (можно оставить пустым — тогда только кнопка)
          <textarea name="promo_text" rows="3" maxlength="300">${shop.promo.text}</textarea>
        </label>
        <label>Надпись на кнопке
          <input type="text" name="promo_button" maxlength="40" value="${shop.promo.button}">
        </label>
        <label>Ссылка — https://t.me/…
          <input type="text" name="promo_url" maxlength="200" inputmode="url" value="${shop.promo.url}" placeholder="https://t.me/имя_бота">
        </label>
        <button type="submit" class="primary">Сохранить рекламу</button>
      </form>

      <h2 id="referral">Реферальная программа</h2>
      <p class="muted">У каждого покупателя в боте есть кнопка «🎁 Пригласить друга» с личной ссылкой. Друг, который ещё ничего не оплачивал, получает половину скидки на первую покупку. Когда он оплатит, пригласившему начисляется скидка на следующую покупку — через указанное число дней (если друг вернёт деньги раньше, скидка снимается). Скидки не суммируются: на заказ одна. Если друг вернул деньги, а скидку уже потратили, срок заказа со скидкой убавится на долю скидки.</p>
      <p class="muted">Пришли по ссылкам: ${shop.referralStats.joined}, оплатили: ${shop.referralStats.paid}. Скидок начислено: ${shop.referralStats.rewards.total}, потрачено: ${shop.referralStats.rewards.used}, снято: ${shop.referralStats.rewards.revoked}.</p>
      <form method="post" action="/admin/shop/referral" class="stack">
        <label class="check"><input type="checkbox" name="referral_enabled" value="1"${shop.referral.enabled ? html` checked` : ''}> Программа включена</label>
        <label>Скидка пригласившему, % (другу — половина: сейчас ${Math.floor(shop.referral.percent / 2)}%)
          <input type="number" name="referral_percent" min="1" max="90" value="${shop.referral.percent}">
        </label>
        <label>Скидка пригласившему доступна через, дней после оплаты друга (0 — сразу)
          <input type="number" name="referral_hold" min="0" max="90" value="${shop.referral.holdDays}">
        </label>
        <label>Текст на экране «Пригласить друга». Подставляются: {скидка} — скидка пригласившему, {скидка_другу} — скидка другу, {ссылка} — личная ссылка
          <textarea name="referral_text" rows="6" maxlength="${REFERRAL_TEXT_MAX}">${shop.referral.text}</textarea>
        </label>
        <button type="submit" class="primary">Сохранить программу</button>
      </form>

      <h2 id="clients">Покупатели</h2>
      ${shop.clients.length
        ? html`<ul class="devices compact">${shop.clients.map((m) => html`
        <li><b>${m.code}</b> · ${devicesLabel(m.slots.length || m.device_limit)} <span class="status">${m.slots.length
          ? slotsSummary(m.slots, nowMs)
          : `закончился ${formatMsk(m.paid_until)}`}${m.status === 'paused' ? ' · на паузе' : ''}</span></li>`)}</ul>
      <p class="muted">У каждого ключа свой срок. Пауза и удаление — в админке, раздел «Участники». Добавить дни всем ключам покупателя — /gift КОД ДНИ в боте.</p>`
        : html`<p class="muted">Покупателей пока нет.</p>`}

      <h2 id="history">Последние заказы</h2>
      ${shop.recent.length
        ? html`<ul class="events">${shop.recent.map((order) => html`
        <li>
          <span class="muted">${formatMsk(order.paid_at ?? order.created_at)}</span> ${orderLine(order)} · ${order.status === 'paid' ? ORDER_METHOD[order.method] ?? ORDER_STATUS.paid : ORDER_STATUS[order.status] ?? order.status}${order.code ? html` · <b>${order.code}</b>` : ''}${order.refunded ? html` · <b>возвращено ${formatRub(order.refunded)}</b>` : ''}
          ${order.status === 'paid' && order.kind === 'paid' && order.refunded < order.amount && !refundOrders.has(order.id)
            ? html`<form method="post" action="/admin/orders/${order.id}/refund" class="inline refund" data-confirm="Вернуть деньги по заказу №${order.id}? Пустая сумма возвращает остаток (${order.amount - order.refunded} ₽). При полном возврате портал снимет оставшийся срок этого заказа. Возврат необратим.${referralRefundNote(order.referral)}">
            <input type="number" name="amount" min="1" max="${order.amount - order.refunded}" placeholder="${order.amount - order.refunded}" aria-label="Сумма возврата, ₽">
            ${order.referral?.used ? html`<label class="check"><input type="checkbox" name="forgive" value="1"> не убавлять срок ${order.referral.code}</label>` : ''}
            <button type="submit" class="danger">Вернуть деньги</button>
          </form>`
            : ''}
        </li>`)}</ul>`
        : html`<p class="muted">Заказов ещё не было.</p>`}`
  });
}

// Вход в мини-приложение: static/tg.js берёт данные запуска из адреса и отправляет форму.
// Без скрипта или вне Telegram страница объясняет, откуда её открывать.
function miniAppPage() {
  return layout({
    title: 'Кабинет',
    miniApp: true,
    body: html`
      <h1>Открываем кабинет…</h1>
      <form method="post" action="/tg" data-tg-login hidden>
        <input type="hidden" name="init_data">
        <button type="submit" class="primary">Открыть кабинет</button>
      </form>
      <p class="muted" data-tg-outside>Эта страница открывается из бота Nomad VPN: кнопка «📱 Открыть кабинет». В браузере кабинет открывается по личной ссылке.</p>`
  });
}

// Открыли мини-приложение, а доступа у этого чата нет
function miniAppNoAccessPage({ botUrl, isAdmin }) {
  return layout({
    title: 'Нет доступа',
    miniApp: true,
    body: isAdmin
      ? html`
      <h1>Здесь кабинет покупателя</h1>
      <p>Админка и ваши устройства открываются по вашей личной ссылке в браузере.</p>`
      : html`
      <h1>Доступа пока нет</h1>
      <p>Купите доступ или возьмите пробный в боте — потом кабинет откроется здесь же.</p>
      ${botUrl ? html`<p><a class="button" href="${botUrl}">Вернуться в бота</a></p>` : ''}`
  });
}

function errorPage({ status, message, member }) {
  return layout({
    title: 'Ошибка',
    member,
    body: html`
      <h1>${status === 404 ? 'Не найдено' : 'Не получилось'}</h1>
      <p>${message}</p>
      <p><a href="/">На главную</a></p>`
  });
}

export {
  html,
  render,
  formatBytes,
  formatAgo,
  landingPage,
  invitePage,
  personalLinkPage,
  cabinetPage,
  miniAppPage,
  miniAppNoAccessPage,
  devicePage,
  adminPage,
  inviteCreatedPage,
  telegramLinkPage,
  adminConfirmPage,
  rebootPage,
  shopPage,
  errorPage,
  memberState
};
