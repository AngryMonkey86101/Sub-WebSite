import { setTimeout as delay } from 'node:timers/promises';

const RETRY_SECONDS = [5, 15];
const MAX_WAIT_SECONDS = 60;
const temporary = (status) => status === 408 || status === 429 || status >= 500;
const NETWORK_ERRORS = new Set([
  'AbortError', 'TimeoutError', 'TypeError', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED',
  'ECONNRESET', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'
]);

// У DuckDNS значима первая строка. Прокси может вернуть целую страницу или URL с токеном.
// Ограничиваем и чтение ответа, и текст, который попадёт в журнал.
async function readReply(res, token) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of res.body ?? []) {
    bytes += chunk.byteLength;
    if (bytes > 4096) return 'длиннее 4 КБ, содержимое скрыто';
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  const first = text.split('\n', 1)[0].trim();
  if (first === 'OK' || first === 'KO') return first;
  if (!text.trim()) return 'пустой';
  if (first.startsWith('<')) return 'HTML';
  if (/^[a-zA-Z0-9 .,!:_-]{1,100}$/.test(first) && !first.toLowerCase().includes(token.toLowerCase())) return first;
  return 'нестандартный, содержимое скрыто';
}

function retryAfterSeconds(header, now) {
  if (!header) return 0;
  if (/^\d+$/.test(header)) return Number(header);
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.ceil((at - now()) / 1000) : 0;
}

async function requestUpdate(url, token, fetch) {
  let res;
  let reply;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: 'manual' });
    reply = await readReply(res, token);
  } catch (err) {
    const code = err?.cause?.code ?? err?.name;
    const reason = NETWORK_ERRORS.has(code) ? code : 'ошибка сети';
    const detail = res ? `HTTP ${res.status}, ответ не прочитан` : 'нет HTTP-ответа';
    return { res, detail, message: `DuckDNS недоступен (${reason})`, retryable: !res || res.ok || temporary(res.status) };
  }
  const detail = `HTTP ${res.status}, ответ «${reply}»`;
  if (res.ok && reply === 'OK') return { detail };
  if (res.ok && reply === 'KO') {
    return { detail, message: 'DuckDNS отклонил обновление — проверьте DUCKDNS_TOKEN в .env и что имена есть в этом аккаунте' };
  }
  return { res, detail, message: 'DuckDNS не подтвердил обновление', retryable: res.ok || temporary(res.status) };
}

// Повторяем только один и тот же запрос переключения. IP и набор имён на всех попытках одинаковы.
async function updateDuckDns({ hosts, ip, token, fetch, now, log, retry, sleep = delay }) {
  const query = new URLSearchParams({
    domains: hosts.map((h) => h.slice(0, -'.duckdns.org'.length)).join(','),
    token, ip, verbose: 'true'
  });
  const url = `https://www.duckdns.org/update?${query}`;
  const delays = retry ? RETRY_SECONDS : [];
  for (let i = 0; ; i++) {
    const { res, detail, message, retryable } = await requestUpdate(url, token, fetch);
    const attempt = retry ? `попытка ${i + 1}/${delays.length + 1}, ` : '';
    if (!message) {
      if (i > 0) log.log(`✓ DuckDNS — ${attempt}${detail}`);
      return;
    }
    const wait = Math.max(delays[i] ?? 0, retryAfterSeconds(res?.headers?.get('retry-after'), now));
    if (retryable && i < delays.length && wait <= MAX_WAIT_SECONDS) {
      log.log(`⚠ ${message} — ${attempt}${detail}. Повтор через ${wait} с`);
      await sleep(wait * 1000);
      continue;
    }
    const limit = retry && retryable && wait > MAX_WAIT_SECONDS ? `. Retry-After больше ${MAX_WAIT_SECONDS} с` : '';
    throw new Error(`${message} — ${attempt}${detail}${limit}`);
  }
}

export { updateDuckDns };
