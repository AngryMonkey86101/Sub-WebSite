// Клиент API Zomro. Панель Zomro — BILLmanager (ISPsystem): запрос — это func=<функция> и параметры,
// ответ — JSON при out=json. Заказы идут через instances.order.param и period (docs/PLAN.md).
import { setTimeout as sleep } from 'node:timers/promises';

const DEFAULT_URL = 'https://api.zomro.com/';
export const isZomroBuilding = status => /^(building|creating|provisioning|installing|pending)$/i.test(status ?? '');
const READ_FIELDS = new Map([
  ['instances', []], ['subaccount', []], ['expense', []], ['instances.order', ['period', 'datacenter']],
  ['instances.order.param', ['period', 'datacenter', 'pricelist', 'sv_field']],
  ['v2.instances.order.param', ['order_period', 'datacenter', 'pricelist']]
]);
const DELAYS = [1000, 3000];
const NETWORK = new Set(['EAI_AGAIN', 'ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED',
  'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'TimeoutError', 'AbortError']);

class ZomroError extends Error {
  constructor(message, { status = null, type = null, code = null, retryAfter = 0 } = {}) {
    super(message);
    this.status = status;
    this.type = type;
    this.code = code;
    this.retryAfter = retryAfter;
    this.temporary = !['auth', 'access'].includes(type) &&
      (NETWORK.has(code) || [408, 429, 500, 502, 503, 504].includes(status));
  }
}

function retryDelay(value, now) {
  if (!value) return 0;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

// Даже сообщение об ошибке формы иногда содержит значения полей запроса.
function safeMessage(message, body) {
  let text = String(message).replace(/[\x00-\x1f\x7f]/g, ' ');
  const auth = body.get('authinfo') ?? '';
  for (const secret of [auth, auth.slice(auth.indexOf(':') + 1), auth.split(':')[0], body.get('password'), body.get('auth'), body.get('username')]) {
    if (!secret) continue;
    for (const value of [secret, encodeURIComponent(secret), new URLSearchParams({ v: secret }).toString().slice(2)]) {
      text = text.replaceAll(value, '[скрыто]');
    }
  }
  return text.replace(/(?:authinfo|auth|password|token|secret|пароль)["']?\s*[:=].*/gi, '[скрыто]')
    .replace(/\S+@\S+\.\S+/g, '[скрыто]').slice(0, 300);
}

// «Классический» JSON BILLmanager: значение — {"$": "..."}, атрибуты — "$имя", списки — массивы.
// Превращает его в обычные объекты: {"$": "x"} → "x", {"$id": "5", "$": "a"} → {id: "5", value: "a"}.
function plain(node) {
  if (Array.isArray(node)) return node.map(plain);
  if (node === null || typeof node !== 'object') return node;
  const keys = Object.keys(node);
  if (keys.length === 1 && keys[0] === '$') return node.$;
  const out = {};
  for (const key of keys) {
    if (key === '$') out.value = node.$;
    else out[key.startsWith('$') ? key.slice(1) : key] = plain(node[key]);
  }
  return out;
}

// Список элементов ответа: в BILLmanager это doc.elem — один объект или массив
function elems(doc) {
  const list = doc?.elem;
  if (list === undefined) return [];
  return Array.isArray(list) ? list : [list];
}

// settings: { url, user, password } — пароль хранится только в памяти процесса
function createZomro({ settings, fetch = globalThis.fetch, timeoutMs = 30000, wait = sleep, now = Date.now, trace = () => {} }) {
  const base = new URL(settings.url || DEFAULT_URL);
  let session = null;

  async function request(params, auth, limit) {
    const body = new URLSearchParams({ out: 'json', lang: 'ru', ...params });
    if (auth) {
      if (session) body.set('auth', session);
      else body.set('authinfo', `${settings.user}:${settings.password}`);
    }
    let res, text;
    try {
      res = await fetch(base, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(limit)
      });
      text = await res.text();
    } catch (err) {
      // У DOMException.name = TimeoutError, но code — число (23).
      const code = [err.cause?.code, err.code, err.name].find((c) => NETWORK.has(c)) ?? 'NETWORK_ERROR';
      throw new ZomroError(`Zomro недоступна (${code})`, { code, status: res?.status });
    }
    const meta = { status: res.status, retryAfter: retryDelay(res.headers?.get?.('retry-after'), now()) };
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new ZomroError(`Zomro ответила не JSON (HTTP ${res.status}, ${Buffer.byteLength(text)} байт) — проверьте адрес API`, meta);
    }
    const doc = plain(data?.doc ?? data);
    const error = doc?.error;
    if (error) {
      const message = typeof error === 'object' ? error.msg ?? error.value ?? error.type ?? 'ошибка' : String(error);
      const type = ['auth', 'access', 'value', 'missing', 'unknown', 'limit'].includes(error.type) ? error.type : 'api';
      if (type === 'auth' || /авториз|authentication failed/i.test(String(message))) throw new ZomroError('Zomro не приняла логин или пароль', { ...meta, type: 'auth' });
      throw new ZomroError(`Zomro: ${safeMessage(message, body)}`, { ...meta, type });
    }
    if (!res.ok) throw new ZomroError(`Zomro ответила HTTP ${res.status}`, meta);
    return { doc, status: res.status };
  }

  // Разрешаем повторы только для известных запросов чтения. Ни один запрос с
  // подтверждением, в том числе заказ, удаление и вход, не повторяем автоматически.
  async function raw(params, { auth = true, deadline = Infinity, shouldStop } = {}) {
    const fields = READ_FIELDS.get(params.func);
    const read = fields && Object.keys(params).every((key) => key === 'func' || fields.includes(key));
    const label = `Zomro ${params.func}${params.sok ? ' (подтверждение)' : ''}`;
    for (let i = 0; ; i++) {
      shouldStop?.();
      const left = deadline - now();
      if (left <= 0) throw new ZomroError('Истекло время ожидания API Zomro', { code: 'ETIMEDOUT' });
      try {
        const { doc, status } = await request(params, auth, Math.min(timeoutMs, left));
        trace(`${label} — HTTP ${status}, попытка ${i + 1}`);
        return doc;
      } catch (err) {
        const delay = Math.max(DELAYS[i] ?? 0, err.retryAfter ?? 0);
        const retry = read && err.temporary && i < DELAYS.length && delay <= 30000 && now() + delay < deadline;
        const reason = [err.status && `HTTP ${err.status}`, err.code, err.type].filter(Boolean).join(', ');
        trace(`${label} — ошибка ${reason || 'ответа'}, попытка ${i + 1}${retry ? `, повтор через ${delay / 1000} с` : ''}`);
        if (!retry) throw err;
        await wait(delay);
      }
    }
  }

  // Вход: ключ сессии вместо пароля в каждом запросе. Если func=auth не сработал — authinfo.
  async function login() {
    const doc = await raw({ func: 'auth', username: settings.user, password: settings.password }, { auth: false });
    const id = doc?.auth?.id ?? doc?.auth?.value ?? (typeof doc?.auth === 'string' ? doc.auth : null);
    if (!id) throw new ZomroError('Zomro: вход прошёл без ключа сессии');
    session = id;
    return true;
  }

  const call = (func, params = {}) => raw({ func, ...params });
  const list = async (func, params = {}, options) => elems(await raw({ func, ...params }, options));

  return { login, call, list, base: base.href, hasSession: () => Boolean(session) };
}

export { createZomro, ZomroError, plain, elems, DEFAULT_URL };
