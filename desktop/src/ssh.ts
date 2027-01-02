import { createHash } from 'node:crypto';
import { Client, type ConnectConfig } from 'ssh2';
import { Metrics, Snapshot, type Endpoint, type Reading, type Role } from './contract';

// Не передавать удалённые stderr, баннеры или параметры входа в окно и журналы.
export class UserError extends Error {}
export function message(e: unknown) {
  if (e instanceof UserError) return e.message;
  const { code, level } = (e ?? {}) as { code?: string; level?: string };
  if (level === 'client-authentication') return 'Сервер отклонил вход. Проверьте пользователя и способ входа.';
  if (code === 'ECONNREFUSED') return 'Порт SSH закрыт или служба не запущена.';
  if (code === 'ENETUNREACH' || code === 'EHOSTUNREACH') return 'Нет маршрута до сервера.';
  if (code === 'ETIMEDOUT' || level === 'client-timeout') return 'Время ожидания SSH истекло.';
  return 'Не удалось установить соединение. Проверьте SSH, ключ и права пользователя.';
}
export function fingerprint(raw: Buffer) {
  return 'SHA256:' + createHash('sha256').update(raw).digest('base64').replace(/=+$/, '');
}
const timeout = 15000;
function settings(ep: Endpoint) {
  return { host: ep.host, port: ep.port, username: ep.user, readyTimeout: timeout };
}

// Разрываем первое соединение прямо на обмене ключами, до аутентификации.
export function inspect(ep: Endpoint): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    client.on('error', reject).once('close', () => reject(new UserError('SSH не вернул ключ хоста.')));
    client.connect({ ...settings(ep), hostVerifier: (raw: Buffer) => {
      resolve(fingerprint(raw));
      return false;
    } });
  });
}
export type Credentials = Pick<ConnectConfig, 'password' | 'privateKey' | 'passphrase' | 'agent'>;
export function authenticate(ep: Endpoint, pin: string, credentials: Credentials, signal: AbortSignal): Promise<Client> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    const abort = () => { reject(new UserError('Подключение отменено.')); client.destroy(); };
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    client.on('error', reject);
    client.once('close', () => {
      signal.removeEventListener('abort', abort);
      reject(new UserError('SSH-соединение закрыто.'));
    });
    client.once('ready', () => {
      signal.removeEventListener('abort', abort);
      // ssh2 держит копию параметров даже после успешного входа.
      const cfg = (client as unknown as { config?: Credentials }).config;
      if (cfg) { delete cfg.password; delete cfg.privateKey; delete cfg.passphrase; }
      resolve(client);
    });
    try {
      client.connect({ ...settings(ep), ...credentials, keepaliveInterval: 10000, keepaliveCountMax: 2,
        hostVerifier: (raw: Buffer) => {
          if (fingerprint(raw) === pin) return true;
          reject(new UserError('Ключ хоста изменился. Вход заблокирован.'));
          return false;
        }
      });
    } catch (e) { reject(e); client.destroy(); }
  });
}

export function parseReading(role: Role, host: string, output: string): Reading {
  try {
    const lines = output.trim().split('\n');
    if (lines.length !== (role === 'dispatcher' ? 2 : 1)) throw new Error();
    const metrics = Metrics.parse(JSON.parse(lines[0]));
    if (role === 'vpn') return { host, metrics };
    return { host, metrics, snapshot: Snapshot.parse(JSON.parse(lines[1])) };
  } catch {
    throw new UserError('Неожиданный формат данных. Проверьте версию диспетчера и вывод при входе по SSH.');
  }
}

// Команда и сценарий задаются приложением. Интерфейс не может передать shell-код.
export function collect(client: Client, role: Role, host: string, script: string): Promise<Reading> {
  return new Promise((resolve, reject) => {
    let ended = false;
    const finish = (err?: unknown, data?: Reading) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      client.removeListener('close', lost);
      if (err) reject(err);
      else resolve(data!);
    };
    const lost = () => finish(new UserError('Связь с VPS потеряна. Подключитесь заново.'));
    const timer = setTimeout(() => {
      finish(new UserError('VPS не вернул данные за 15 секунд.'));
      client.destroy();
    }, timeout);
    client.once('close', lost);
    client.exec('bash -s', (err, stream) => {
      if (err) return finish(err);
      if (ended) { stream.destroy(); return; }
      const chunks: Buffer[] = [];
      let size = 0;
      stream.on('error', finish);
      stream.stderr.on('error', finish).resume();
      stream.on('data', (b: Buffer) => {
        if ((size += b.length) > 512 * 1024) {
          finish(new UserError('Ответ сервера превысил допустимый размер.'));
          stream.destroy();
        } else chunks.push(b);
      });
      stream.on('close', (code: number) => {
        if (ended) return;
        if (code === 42) return finish(new UserError('Не найден единственный работающий контейнер dispatcher в Docker Compose.'));
        if (code !== 0) return finish(new UserError(role === 'dispatcher'
          ? 'Нет доступа к Docker или данным диспетчера. Проверьте права и совместимость версии.'
          : 'Не удалось прочитать показатели Linux. Проверьте доступ к /proc и df.'));
        try { finish(null, parseReading(role, host, Buffer.concat(chunks).toString())); }
        catch (e) { finish(e); }
      });
      stream.end(script);
    });
  });
}
