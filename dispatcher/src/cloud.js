import { randomInt } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { createZomro, ZomroError, isZomroBuilding } from './zomro.js';
import { orderTerms, orderReply, dailyPrice, publicImages } from './zomroForm.js';
import { expiry } from './billing.js';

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

// Сменить тариф можно только после проверки конкретного VPS. Ошибки
// чтения, отсутствие VPS в списке и тайм-аут SSH сюда не попадают.
class ZomroBuildError extends ZomroError {
  constructor(server, reason) {
    super(`VPS ${server.name} (id ${server.id}) ${reason}, состояние: ${server.status}`);
    this.server = server;
  }
}

class ZomroBuildTimeout extends ZomroBuildError {
  constructor(server, limitMs) {
    super(server, `не собрался за ${limitMs / 60000} мин`);
  }
}

// BILLmanager передаёт флаги строками. Неизвестные значения не должны
// попасть в журнал или дать разрешение на ещё одну оплату.
const moduleFlag = value => typeof value === 'string' && /^(on|off)$/i.test(value.trim()) ? value.trim().toLowerCase() : '?';

function failedModules(server) {
  if (!isZomroBuilding(server.status) && !/^(error|failed|build_failed)$/i.test(server.status)) return [];
  const flags = [];
  if (server.moduleFailed === 'on') flags.push('module_failed');
  if (server.processingModuleFailed === 'on') flags.push('processingmodule_failed');
  return flags;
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
function shape(x, offset) {
  return {
    id: String(x.id ?? x.elid ?? ''),
    name: x.servername ?? '',
    title: x.name ?? '',
    ip: isIPv4(x.ip) && x.ip !== '0.0.0.0' ? x.ip : null,
    status: x.instance_status ?? null,
    moduleFailed: moduleFlag(x.module_failed),
    processingModuleFailed: moduleFlag(x.processingmodule_failed),
    pricelist: String(x.pricelist_id ?? x.pricelist ?? ''),
    datacenter: String(x.datacenter ?? ''),
    cost: x.cost ?? null,
    paidUntil: expiry(x, offset),
    // Исторический образ сервера годится только для диагностики.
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
    return (await zomro.list('instances', {}, options)).map(x => shape(x, settings.billingOffset));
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
    os = (await pickOs({ pricelist, datacenter, current: os, form })).id;
    trace(`Zomro — тариф ${pricelist}, ДЦ ${datacenter}, IPv4 ${ip.field}=${ip.key}, instances_os=${os} (${form.source}), autoprolong=${autoprolong}, цена формы: ${price ? price + ' EUR за день' : 'не указана'}`);
    // Записать намерение на диск только после проверки имени и до платного запроса.
    beforeSubmit?.(name, { pricelist, datacenter, os, price }, known);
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
  async function waitFor(name, { timeoutMs = settings.buildTimeout ?? 90 * 60000, everyMs = 15000, reportMs = 5 * 60000,
    progress, shouldStop, expected, onFound, buildLimitMs, checkBuildErrors = false } = {}) {
    const started = now();
    const deadline = started + timeoutMs;
    const buildDeadline = buildLimitMs ? started + buildLimitMs : Infinity;
    // Если общий предел совпал с порогом смены тарифа, один раз уточняем
    // статус на границе. За последний интервал опроса VPS мог уже ожить.
    let finalCheck = buildDeadline === deadline;
    let reported = started;
    let seen = null;
    let confirming = null;
    let present = false;
    let failure = null;
    let retryAt = started;
    while (now() < deadline || finalCheck) {
      const pollStarted = now();
      const last = pollStarted >= deadline;
      if (last) finalCheck = false;
      let matches = [];
      if (now() < retryAt) {
        shouldStop?.(); // даже при длинном Retry-After поддерживаем отмену и отчёт о ходе
      } else {
        try {
          const all = await servers({ deadline: last ? now() + 30000 : deadline, shouldStop });
          matches = all.filter((s) => s.name === name);
          if (matches.length === 1 && all.some(s => s !== matches[0] && s.id === matches[0].id)) {
            throw Object.assign(new ZomroError(`Повторяющийся ID VPS ${name} в списке Zomro`), { unconfirmed: true });
          }
          failure = null;
        } catch (err) {
          if (!(err instanceof ZomroError)) throw err; // в том числе отмена оператором
          if (!err.temporary) {
            err.unconfirmed ||= Boolean(buildLimitMs) || !seen;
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
        if (checkBuildErrors && (!seen || confirming || seen.status !== found.status || seen.moduleFailed !== found.moduleFailed ||
            seen.processingModuleFailed !== found.processingModuleFailed || now() - reported >= reportMs)) {
          trace(`Zomro VPS ${found.id} — instance_status=${found.status ?? '?'}, module_failed=${found.moduleFailed}, processingmodule_failed=${found.processingModuleFailed}`);
        }
        seen = found;
        if (found.ip && found.status === 'active') {
          const cost = dailyPrice(found.cost);
          const differs = cost && expected?.price && Math.abs(Number(cost) - Number(expected.price)) > 0.005001;
          trace(`Zomro instances — VPS ${found.id}, цена: ${cost ? cost + ' EUR / День' : 'суточная цена не распознана'}${differs ? ' (отличается от формы)' : ''}`);
          return found;
        }
        if (checkBuildErrors) {
          const flags = failedModules(found);
          const confirmed = flags.filter(flag => confirming?.includes(flag));
          if (confirmed.length) {
            shouldStop?.();
            throw new ZomroBuildError(found, `— подтверждена ошибка сборки (${confirmed.map(f => f + '=on').join(', ')})`);
          }
          // Перечитываем только instances, без паузы и без повторной отправки заказа.
          // Противоречивый ответ возвращает нас к обычному интервалу опроса.
          if (!confirming && flags.length && !last && (pollStarted < buildDeadline || !isZomroBuilding(found.status))) {
            confirming = flags;
            trace(`Zomro VPS ${found.id} — сразу перепроверяю ошибку сборки`);
            continue;
          }
        }
        if (pollStarted >= buildDeadline && isZomroBuilding(found.status)) {
          shouldStop?.();
          throw new ZomroBuildTimeout(found, buildDeadline - started);
        }
      }
      confirming = null;
      if (progress && now() - reported >= reportMs) {
        reported = now();
        progress({ minutes: Math.round((now() - started) / 60000), status: failure?.message ?? (found ? found.status ?? '?' : 'ещё нет в списке') });
      }
      const at = now();
      const delay = Math.min(everyMs, deadline - at, pollStarted < buildDeadline ? buildDeadline - at : Infinity);
      if (delay > 0) await wait(delay);
    }
    const minutes = Math.round(timeoutMs / 60000);
    const message = seen ? `Сервер ${name} не стал активным за ${minutes} мин (состояние: ${seen.status ?? '?'})`
      : `Сервер ${name} не появился в списке за ${minutes} мин — проверьте заказ и баланс в кабинете Zomro`;
    throw Object.assign(new ZomroError(message + (failure ? `. ${failure.message}` : '')), { unconfirmed: !seen || Boolean(buildLimitMs && (!present || !seen.status)) });
  }

  // Удалить сервер. Только свои (имя с PREFIX) — или явно разрешённый (allow: id прежнего
  // рабочего сервера, который диспетчер принял под управление).
  async function remove(id, { allow = null, expectedName, guard } = {}) {
    const matches = (await servers()).filter(s => s.id === String(id));
    if (matches.length > 1) throw new ZomroError('Неоднозначный ID для удаления VPS');
    const [target] = matches;
    if (!target) return false;
    if ((expectedName && target.name !== expectedName) || (guard && !await guard(target))) throw new ZomroError('Защита VPS от удаления');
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

  // Форма заказа тарифа в дата-центре. Без sok ничего не заказывается.
  const asList = (x) => (Array.isArray(x) ? x : x === undefined || x === null ? [] : [x]);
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

  // Для диагностики сохраняем обе формы v1 и только список образов из v2.
  const orderFormRaw = ({ pricelist, datacenter }) => orderForm({ pricelist, datacenter, raw: true });

  async function orderForm({ pricelist, datacenter, validate = false, raw = false }) {
    const doc = await zomro.call('instances.order.param', formParams(pricelist, datacenter));
    const terms = validate ? orderTerms(doc) : null;
    const target = { pricelist, datacenter };
    let images = publicImages(doc, target);
    let source = 'v1';
    let sv;
    if (!images.length || raw) {
      try {
        sv = await zomro.call('instances.order.param', { ...formParams(pricelist, datacenter), sv_field: 'instances_os' });
      } catch (err) {
        if (err.temporary || ['auth', 'access'].includes(err.type)) throw err;
        sv = { error: err.message };
      }
    }
    if (!images.length) {
      images = publicImages(sv, target);
      source = 'v1 sv_field';
    }
    if (!images.length) {
      // v2 только для чтения instances_os. Цена, IPv4, продление и оплата остаются на v1.
      const catalogue = await zomro.call('v2.instances.order.param', { ...target, order_period: '-50' });
      images = publicImages(catalogue, target);
      source = 'v2';
    }
    if (raw) return { form: doc, sv, images, source };
    return { images, source, terms };
  }

  async function osImages({ pricelist, datacenter }) {
    return (await orderForm({ pricelist, datacenter })).images;
  }

  // Настройка — только предпочтение среди доступных образов. Zomro меняет UUID
  // при обновлениях, в том числе когда название Ubuntu остаётся прежним.
  async function pickOs({ pricelist, datacenter, current = settings.os, form = null }) {
    form ??= await orderForm({ pricelist, datacenter, validate: true });
    const images = form.images.filter(o => /^Ubuntu\s+24\.04(?:\s+(?:LTS|x64|amd64|x86_64))*$/i.test(o.name));
    const selected = images.find(o => o.id === current);
    if (selected) return selected;
    if (new Set(images.map(o => o.id)).size !== 1) {
      const reason = images.length ? 'несколько образов' : 'нет подтверждённого образа';
      throw new ZomroError(`Тариф ${pricelist}, ДЦ ${datacenter} — ${reason} Ubuntu 24.04. Проверьте order-form ${pricelist} ${datacenter}`);
    }
    return images[0];
  }

  // Какие тарифы можно заказать прямо сейчас: для каждого — форма заказа (только чтение, по
  // запросу на тариф). datacenter — только этот дата-центр. Итог: тариф + can, os или reason.
  async function check({ datacenter = null, list = null } = {}) {
    const all = list ?? (await tariffs());
    const out = [];
    for (const t of all.filter((x) => !datacenter || x.datacenter === String(datacenter))) {
      if (!t.available) {
        out.push({ ...t, can: false, reason: 'распродан' });
        continue;
      }
      try {
        const os = await pickOs({ pricelist: t.pricelist, datacenter: t.datacenter });
        out.push({ ...t, can: true, os });
      } catch (err) {
        if (err.temporary || ['auth', 'access'].includes(err.type)) throw err;
        out.push({ ...t, can: false, reason: err.message });
      }
    }
    return out;
  }

  const expenses = () => zomro.list('expense');
  return { provider: 'zomro', servers, server, expenses, balance, order, waitFor, remove, removeWhenReady, tariffs, osImages, orderForm, orderFormRaw, pickOs, check, listsOf, fieldsOf: fieldsList };
}

export { createCloud, newPassword, strongPassword, serverName, shape, notReady, parsePrice, PREFIX, ZomroBuildError, ZomroBuildTimeout };
