import { randomInt } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { createZomro, ZomroError } from './zomro.js';
import { orderTerms, orderReply, dailyPrice } from './zomroForm.js';

// Серверы VPN у Zomro: заказ, ожидание, список, удаление, баланс (docs/PLAN.md, раздел 15, этап 4).
//
// Что известно по проверке на живом аккаунте (dispatcher/scripts/zomro-probe.mjs, 13.11.2026):
//   - облачные VPS — func=instances (модуль Fleio), вход — authinfo (логин и пароль в запросе);
//   - заказ — func=instances.order.param: pricelist, datacenter, period=-50 (посуточно),
//     instances_os (номер образа), servername, password (root), autoprolong, licence_agreement;
//     IPv4 — дополнение из формы конкретного тарифа; оплата — с лицевого счёта;
//   - тарификация почасовая (it_accurate_billing=hours): удалённый сервер дальше не оплачивается;
//   - баланс — func=subaccount.
// Ответ на заказ сверяем с instances. Пробный заказ и удаление — команда zomro-test.
//
// Диспетчер трогает только свои серверы: их имя начинается с PREFIX. Ваши прочие серверы у Zomro
// он видит в списке, но удалить не может.

const PREFIX = 'family-vpn-';

// Zomro не удаляет сервер, пока он собирается: «Услуга не активна». Это «подождать», а не сбой
const notReady = (err) => /не активн|not active|inactive/i.test(String(err?.message ?? ''));
const NAME = /^family-vpn-[a-z0-9-]{1,40}$/;

// Только свежий ответ о продолжающейся сборке разрешает сменить тариф.
// Отсутствие VPS в списке, отказ API и тайм-аут SSH сюда не попадают.
class ZomroBuildTimeout extends ZomroError {
  constructor(server, limitMs) {
    super(`VPS ${server.name} (id ${server.id}) не собрался за ${limitMs / 60000} мин, состояние: ${server.status}`);
    this.server = server;
  }
}

// Пароль root нового сервера: 24 символа — строчные, заглавные, цифры и спецсимволы (не меньше
// двух). Zomro требует минимум 12 символов и хотя бы по одной строчной, заглавной, цифре и
// спецсимволу; если пароль не подходит, сервер не собирается, а висит «в сборке» без ошибки
// (ответ поддержки Zomro, 14.11.2026). Спецсимволы — только безопасные для оболочки, URL и JSON
// (без $ ` \ " ' ! & ; | < > и пробела); первый символ — буква.
const PASSWORD_SETS = ['abcdefghijkmnpqrstuvwxyz', 'ABCDEFGHJKLMNPQRSTUVWXYZ', '23456789', '@#%+=_-'];
const PASSWORD_RULE = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=(?:.*[@#%+=_-]){2})[A-Za-z][A-Za-z0-9@#%+=_-]{11,}$/;

function newPassword(length = 24) {
  const [lower, upper, digits, special] = PASSWORD_SETS;
  const all = PASSWORD_SETS.join('');
  const pick = (set) => set[randomInt(set.length)];
  const rest = [pick(lower), pick(upper), pick(digits), pick(special), pick(special)];
  while (rest.length < length - 1) rest.push(pick(all));
  for (let i = rest.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  return `${pick(lower + upper)}${rest.join('')}`;
}

// Подходит ли пароль под требования хостера (проверка перед заказом)
const strongPassword = (p) => typeof p === 'string' && PASSWORD_RULE.test(p);

const pad = (n) => String(n).padStart(2, '0');
function serverName(ms) {
  const d = new Date(ms);
  return `${PREFIX}${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`;
}

// Цена тарифа из формы заказа. Со скидкой Zomro отдаёт HTML:
//   <font color='red'><b>-20.03%</b></font> <del>0.36 EUR за день</del><font color='red'> <b>0.29 EUR за день</b></font>
// Итог — { text: '0.29 EUR за день', perDay: 0.29, was: 0.36, discount: '-20.03%' }
function parsePrice(raw) {
  const html = String(raw ?? '');
  const strip = (s) => s.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  const number = (s) => {
    const m = String(s).match(/(\d+(?:[.,]\d+)?)\s*[A-Z]{3}/);
    return m ? Number.parseFloat(m[1].replace(',', '.')) : null;
  };
  const old = html.match(/<del>([\s\S]*?)<\/del>/i);
  const rest = strip(html.replace(/<del>[\s\S]*?<\/del>/gi, ' '));
  const discount = rest.match(/[-−]\s?\d+(?:[.,]\d+)?\s?%/)?.[0].replace(/\s/g, '') ?? null;
  const text = strip(rest.replace(/[-−]\s?\d+(?:[.,]\d+)?\s?%/, ''));
  return { text, perDay: number(text), was: old ? number(strip(old[1])) : null, discount };
}

// Сервер в удобном виде; IP — только IPv4
function shape(x) {
  return {
    id: String(x.id ?? x.elid ?? ''),
    name: x.servername ?? '',
    title: x.name ?? '',
    ip: isIPv4(x.ip) && x.ip !== '0.0.0.0' ? x.ip : null,
    status: x.instance_status ?? null,
    pricelist: String(x.pricelist_id ?? x.pricelist ?? ''),
    datacenter: String(x.datacenter ?? ''),
    cost: x.cost ?? null,
    // образ ОС, с которого сервер собран: тот же номер годится для заказа в этом дата-центре
    os: typeof x.instances_os === 'string' && x.instances_os ? x.instances_os : null,
    osName: [x.os_distro, x.os_version].filter((v) => typeof v === 'string' && v).join(' '),
    ours: NAME.test(x.servername ?? ''),
    provider: 'zomro'
  };
}

// settings — config.zomro: { url, user, password, pricelist, datacenter, os }
function createCloud({ settings, fetch = globalThis.fetch, now = () => Date.now(), wait = sleep, trace = () => {} }) {
  const zomro = createZomro({ settings, fetch, now, wait, trace });

  async function servers(options) {
    return (await zomro.list('instances', {}, options)).map(shape);
  }

  async function server(id) {
    return (await servers()).find((s) => s.id === String(id)) ?? null;
  }

  // Баланс в EUR: subaccount.balance — «4.1502 EUR»
  async function balance() {
    const [account] = await zomro.list('subaccount');
    const value = parseFloat(String(account?.balance ?? '').replace(',', '.'));
    if (!Number.isFinite(value)) throw new ZomroError('Zomro не отдала баланс');
    return { amount: value, currency: String(account.balance).replace(/[\d.,\s]/g, '') || 'EUR' };
  }

  // Заказ посуточного сервера. Возвращает имя и пароль root — сервер появится в списке через
  // несколько минут (waitFor). Деньги списываются с лицевого счёта.
  // pricelist и os — другой тариф того же дата-центра (переезд: выбранный нельзя заказать)
  async function order({ name = serverName(now()), password = newPassword(), pricelist = settings.pricelist, os = settings.os } = {}, beforeSubmit) {
    if (!NAME.test(name)) throw new ZomroError(`Имя сервера должно начинаться с ${PREFIX}`);
    if (!strongPassword(password)) throw new ZomroError('Пароль root не подходит Zomro: нужно от 12 символов, строчные, заглавные, цифры и спецсимволы');
    const datacenter = settings.datacenter;
    const form = await orderForm({ pricelist, datacenter, validate: true });
    const known = await servers();
    if (known.some((s) => s.name === name)) throw new ZomroError(`Сервер ${name} уже существует, заказ остановлен`);
    const { ip, autoprolong, price } = form.terms;
    let source = form.images.length ? 'форма' : 'VPS в этом дата-центре';
    try {
      os = (await pickOs({ pricelist, datacenter, current: os, known, form })).id;
    } catch (err) {
      if (!err.noImage || !os) throw err;
      source = 'настройки, образ не подтверждён';
    }
    trace(`Zomro — тариф ${pricelist}, IPv4 ${ip.field}=${ip.key}, ОС: ${source}, autoprolong=${autoprolong}, цена формы: ${price ? price + ' EUR за день' : 'не указана'}`);
    // Записать намерение на диск только после проверки имени и до платного запроса.
    beforeSubmit?.(name, { pricelist, datacenter });
    let warning;
    try {
      const doc = await zomro.call('instances.order.param', {
        ...formParams(pricelist, datacenter),
        autoprolong,
        [ip.field]: ip.key,
        instances_os: os,
        servername: name,
        password,
        use_ssh_key: 'off',
        licence_agreement: 'on',
        order_count: '1',
        skipbasket: 'on',
        sok: 'ok'
      });
      warning = orderReply(doc);
    } catch (err) {
      if (!err.temporary && err.status < 500 && (err.type || err.status >= 400)) {
        err.rejected = true;
        throw err;
      }
      // Ответ мог потеряться уже после списания. Дальше только опрос instances.
      warning = err.message;
    }
    return { name, password, warning, expected: { pricelist, datacenter, price } };
  }

  // Ждать, пока заказанный сервер станет активным и получит IPv4. Zomro собирает долго — предел
  // по умолчанию из настроек (ZOMRO_BUILD_MIN). progress — раз в reportMs: сколько ждём и состояние.
  async function waitFor(name, { timeoutMs = settings.buildTimeout ?? 90 * 60000, everyMs = 15000, reportMs = 5 * 60000, progress, shouldStop, expected, onFound, buildLimitMs } = {}) {
    const started = now();
    const deadline = started + timeoutMs;
    const buildDeadline = buildLimitMs ? Math.min(started + buildLimitMs, deadline) : Infinity;
    // Если общий предел совпал с порогом смены тарифа, один раз уточняем
    // статус на границе. За последний интервал опроса VPS мог уже ожить.
    let finalCheck = buildDeadline === deadline;
    let reported = started;
    let seen = null;
    let present = false;
    let failure = null;
    let retryAt = started;
    while (now() < deadline || finalCheck) {
      const last = now() >= deadline;
      if (last) finalCheck = false;
      let matches = [];
      if (now() < retryAt) {
        shouldStop?.(); // даже при длинном Retry-After поддерживаем отмену и отчёт о ходе
      } else {
        try {
          matches = (await servers({ deadline: last ? now() + 30000 : deadline, shouldStop })).filter((s) => s.name === name);
          failure = null;
        } catch (err) {
          if (!(err instanceof ZomroError)) throw err; // в том числе отмена оператором
          if (!err.temporary) {
            err.unconfirmed = Boolean(buildLimitMs) || !seen;
            throw err;
          }
          failure = err;
          retryAt = now() + err.retryAfter;
        }
      }
      const [found] = matches;
      present = Boolean(found);
      if (found) {
        if (matches.length > 1 || !/^\d+$/.test(found.id) || (seen && seen.id !== found.id) ||
            (expected && (found.pricelist !== String(expected.pricelist) || found.datacenter !== String(expected.datacenter)))) {
          throw Object.assign(new ZomroError(`Нельзя однозначно сопоставить ${name} с заказом в Zomro`), { unconfirmed: true });
        }
        if (!seen) onFound?.(found);
        seen = found;
        if (found.ip && found.status === 'active') {
          const cost = dailyPrice(found.cost);
          const differs = cost && expected?.price && Math.abs(Number(cost) - Number(expected.price)) > 0.005001;
          trace(`Zomro instances — VPS ${found.id}, цена: ${cost ? cost + ' EUR / День' : 'суточная цена не распознана'}${differs ? ' (отличается от формы)' : ''}`);
          return found;
        }
        if (now() >= buildDeadline && /^(building|creating|provisioning|installing|pending)$/i.test(found.status)) {
          shouldStop?.();
          throw new ZomroBuildTimeout(found, buildDeadline - started);
        }
      }
      if (progress && now() - reported >= reportMs) {
        reported = now();
        progress({ minutes: Math.round((now() - started) / 60000), status: failure?.message ?? (found ? found.status ?? '?' : 'ещё нет в списке') });
      }
      const at = now();
      const delay = Math.min(everyMs, deadline - at, at < buildDeadline ? buildDeadline - at : Infinity);
      if (delay > 0) await wait(delay);
    }
    const minutes = Math.round(timeoutMs / 60000);
    const message = seen ? `Сервер ${name} не стал активным за ${minutes} мин (состояние: ${seen.status ?? '?'})`
      : `Сервер ${name} не появился в списке за ${minutes} мин — проверьте заказ и баланс в кабинете Zomro`;
    throw Object.assign(new ZomroError(message + (failure ? `. ${failure.message}` : '')), { unconfirmed: !seen || Boolean(buildLimitMs && (!present || !seen.status)) });
  }

  // Удалить сервер. Только свои (имя с PREFIX) — или явно разрешённый (allow: id прежнего
  // рабочего сервера, который диспетчер принял под управление).
  async function remove(id, { allow = null } = {}) {
    const target = await server(id);
    if (!target) return false;
    if (!target.ours && String(allow) !== target.id) {
      throw new ZomroError(`Сервер ${target.name || target.id} не создан диспетчером — удалять его он не будет`);
    }
    await zomro.call('instances.delete', { elid: target.id });
    return true;
  }

  // Удалить, как только Zomro позволит: пока сервер собирается, она отвечает «Услуга не активна» —
  // тогда повторять раз в everyMs до timeoutMs. Прочие ошибки — сразу наверх.
  async function removeWhenReady(id, { timeoutMs = settings.buildTimeout ?? 90 * 60000, everyMs = 60000, progress = null, ...rest } = {}) {
    const deadline = now() + timeoutMs;
    for (let attempt = 1; ; attempt++) {
      try {
        return await remove(id, rest);
      } catch (err) {
        if (!notReady(err) || now() >= deadline) throw err;
        if (attempt === 1) progress?.();
        await wait(everyMs);
      }
    }
  }

  // Тарифы для заказа посуточно — по всем дата-центрам. Только чтение: первый шаг заказа
  // (instances.order) без подтверждения ничего не заказывает. Метки тарифа (процессор, тип,
  // «распродано») — из списка фильтров формы: ключ метки → её значение.
  async function tariffs() {
    const asList = (x) => (Array.isArray(x) ? x : x === undefined || x === null ? [] : [x]);
    const first = await zomro.call('instances.order', { period: '-50' });
    const centers = asList(first?.slist)
      .filter((l) => l?.name === 'datacenter')
      .flatMap((l) => asList(l.val))
      .map((v) => ({ id: String(v?.key ?? ''), name: String(v?.$ ?? v?.value ?? '') }))
      .filter((c) => /^\d+$/.test(c.id));
    if (!centers.length) centers.push({ id: String(first?.datacenter ?? settings.datacenter), name: '' });
    const out = [];
    for (const center of centers) {
      const doc = center.id === String(first?.datacenter) ? first : await zomro.call('instances.order', { period: '-50', datacenter: center.id });
      const tags = new Map(asList(doc?.flist?.val).map((t) => [String(t?.key ?? ''), String(t?.value ?? t?.$ ?? '')]));
      const items = asList(doc?.list).flatMap((b) => asList(b?.elem)).filter((e) => e?.pricelist);
      for (const e of items) {
        const labels = asList(e.filter?.tag).map((t) => tags.get(String(t?.$ ?? t)) ?? '').filter(Boolean);
        const price = parsePrice(e.price);
        out.push({
          provider: 'zomro',
          datacenter: center.id,
          datacenterName: center.name,
          pricelist: String(e.pricelist),
          name: String(e.desc ?? ''),
          price: price.text,
          perDay: price.perDay,
          was: price.was,
          discount: price.discount,
          available: e.order_available !== 'off' && !labels.includes('soldout:True'),
          labels
        });
      }
    }
    return out;
  }

  // Форма заказа тарифа в дата-центре (без sok ничего не заказывается). Открылась без ошибки —
  // тариф заказать можно; нет мест или тариф закрыт — Zomro отвечает ошибкой (ZomroError).
  //
  // Образы ОС. На живом аккаунте (14.11.2026) списка образов в форме не оказалось: в ней только
  // дополнения (addon_*) и автопродление. Поэтому образ ищется так:
  //   1) список в форме (slist с «os» или «image» в имени) — если Zomro его когда-нибудь отдаст;
  //   2) тот же запрос с sv_field=instances_os — так BILLmanager догружает зависимые списки;
  //   3) образ уже купленного сервера в этом дата-центре (instances_os в списке серверов) —
  //      так был найден номер, по которому заказы проходили.
  // Номер — любой короткий ключ, не только UUID.
  const asList = (x) => (Array.isArray(x) ? x : x === undefined || x === null ? [] : [x]);
  const imagesOf = (doc) => asList(doc?.slist)
    .filter((l) => /(^|_)(os|image|images|ostempl|template)s?$/i.test(String(l?.name ?? '')))
    .flatMap((l) => asList(l.val))
    .map((v) => ({ id: String(v?.key ?? ''), name: String(v?.value ?? v?.$ ?? '').trim() }))
    .filter((o) => /^[\w.:-]{1,64}$/.test(o.id) && !/^(null|none|0|-1)$/i.test(o.id));
  // имена полей формы из её описания (metadata) — для разбора
  const fieldsOf = (node, out = new Set(), depth = 0) => {
    if (depth > 12 || node === null || typeof node !== 'object') return out;
    if (Array.isArray(node)) {
      for (const x of node) fieldsOf(x, out, depth + 1);
      return out;
    }
    if (typeof node.name === 'string' && /^[\w.-]{1,60}$/.test(node.name)) out.add(node.name);
    for (const v of Object.values(node)) fieldsOf(v, out, depth + 1);
    return out;
  };

  const listsOf = (doc) => asList(doc?.slist).map((l) => `${l?.name ?? ''}(${asList(l?.val).length})`);
  const fieldsList = (metadata) => [...fieldsOf(metadata)];

  const formParams = (pricelist, datacenter) => ({ datacenter: String(datacenter), pricelist: String(pricelist), period: '-50' });

  // как есть — для команды order-form: форма и ответ на догрузку списка образов
  async function orderFormRaw({ pricelist, datacenter }) {
    const doc = await zomro.call('instances.order.param', formParams(pricelist, datacenter));
    let sv;
    try {
      sv = await zomro.call('instances.order.param', { ...formParams(pricelist, datacenter), sv_field: 'instances_os' });
    } catch (err) {
      sv = { error: err.message };
    }
    return { form: doc, sv };
  }

  async function orderForm({ pricelist, datacenter, validate = false }) {
    const doc = await zomro.call('instances.order.param', formParams(pricelist, datacenter));
    const terms = validate ? orderTerms(doc) : null;
    let images = imagesOf(doc);
    let source = 'form';
    if (!images.length) {
      try {
        images = imagesOf(await zomro.call('instances.order.param', { ...formParams(pricelist, datacenter), sv_field: 'instances_os' }));
        source = 'sv_field';
      } catch (err) {
        if (err.temporary || ['auth', 'access'].includes(err.type)) throw err;
        // догрузка не поддерживается — не беда, дальше образ купленного сервера
      }
    }
    const text = (x) => (typeof x === 'object' && x !== null ? x.value ?? x.msg ?? '' : x ?? '');
    const note = ['banner', 'msg', 'message', 'warning', 'info']
      .map((k) => String(text(doc?.[k])).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join('; ')
      .slice(0, 300);
    return { images, source, terms, lists: listsOf(doc), fields: fieldsList(doc?.metadata).slice(0, 40), note };
  }

  async function osImages({ pricelist, datacenter }) {
    return (await orderForm({ pricelist, datacenter })).images;
  }

  // Образы купленных серверов в дата-центре: сначала рабочие, потом прочие
  function serverImages(list, datacenter) {
    const seen = new Map();
    for (const s of [...list].sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active'))) {
      if (s.os && s.datacenter === String(datacenter) && !seen.has(s.os)) seen.set(s.os, { id: s.os, name: s.osName || `как у сервера ${s.name || s.id}`, from: s.name || s.id });
    }
    return [...seen.values()];
  }

  // Образ для заказа: прежний, если он есть; иначе Ubuntu 24.04, затем 22.04; образ купленного
  // сервера в этом дата-центре — если ничего другого нет. Форма не открылась — ошибка Zomro как есть.
  // known — список серверов, если уже получен (check проверяет много тарифов подряд)
  async function pickOs({ pricelist, datacenter, current = settings.os, known = null, form = null }) {
    form ??= await orderForm({ pricelist, datacenter, validate: true });
    let images = form.images;
    let fromServers = false;
    if (!images.length) {
      images = serverImages(known ?? (await servers()), datacenter);
      fromServers = images.length > 0;
    }
    if (!images.length) {
      const seen = [form.lists.length ? `списки: ${form.lists.join(', ')}` : '', form.fields.length ? `поля: ${form.fields.slice(0, 15).join(', ')}` : ''].filter(Boolean).join('; ') || 'форма пустая';
      const err = new ZomroError(`Форма заказа тарифа ${pricelist} в дата-центре ${datacenter} открылась, но номера образа ОС в ней нет (${seen}${form.note ? `; Zomro пишет: ${form.note}` : ''}), и в этом дата-центре нет ваших серверов, чей образ можно взять. Пришлите вывод: order-form ${pricelist} ${datacenter}`);
      err.noImage = true;
      throw err;
    }
    const found = images.find((o) => o.id === current) ?? images.find((o) => /ubuntu.*24\.04/i.test(o.name)) ?? images.find((o) => /ubuntu.*22\.04/i.test(o.name));
    if (!found) throw new ZomroError(`Для тарифа ${pricelist} нет Ubuntu 24.04 или 22.04 (есть: ${images.slice(0, 6).map((o) => o.name || o.id).join(', ')}) — выберите другой тариф`);
    return { id: found.id, name: fromServers ? `${found.name} (образ вашего сервера ${found.from})` : found.name };
  }

  // Какие тарифы можно заказать прямо сейчас: для каждого — форма заказа (только чтение, по
  // запросу на тариф). datacenter — только этот дата-центр. Итог: тариф + can, os или reason.
  async function check({ datacenter = null, list = null } = {}) {
    const all = list ?? (await tariffs());
    let known = null;
    const out = [];
    for (const t of all.filter((x) => !datacenter || x.datacenter === String(datacenter))) {
      if (!t.available) {
        out.push({ ...t, can: false, reason: 'распродан' });
        continue;
      }
      try {
        const form = await orderForm({ pricelist: t.pricelist, datacenter: t.datacenter, validate: true });
        if (!form.images.length) known ??= await servers();
        const os = await pickOs({ pricelist: t.pricelist, datacenter: t.datacenter, known, form });
        out.push({ ...t, can: true, os });
      } catch (err) {
        if (err.temporary || ['auth', 'access'].includes(err.type)) throw err;
        out.push({ ...t, can: false, noImage: Boolean(err.noImage), reason: err.noImage ? `форма открыта, номер образа ОС неизвестен — order-form ${t.pricelist} ${t.datacenter}` : err.message });
      }
    }
    return out;
  }

  return { provider: 'zomro', servers, server, balance, order, waitFor, remove, removeWhenReady, tariffs, osImages, orderForm, orderFormRaw, pickOs, check, listsOf, fieldsOf: fieldsList };
}

export { createCloud, newPassword, strongPassword, serverName, shape, notReady, parsePrice, PREFIX, ZomroBuildTimeout };
