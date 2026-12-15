import {
  appendFileSync, closeSync, constants, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, readdirSync, readSync, renameSync, statSync, unlinkSync, writeFileSync
} from 'node:fs';
import { join } from 'node:path';

const KEEP = 10;
const directory = (dataDir) => join(dataDir, 'migration', 'history');
const pathFor = (dataDir, id) => join(directory(dataDir), `migrate-${id}.log`);
const current = (dataDir) => join(dataDir, 'migrate.log');
const failure = (dataDir) => join(dataDir, 'migration', 'last-failure.log');

function prepareDirectory(dataDir) {
  const dir = directory(dataDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') return;
  // mkdir не меняет права существующего каталога. Не переходим по символьной ссылке.
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if ((fstatSync(fd).mode & 0o777) !== 0o700) fchmodSync(fd, 0o700);
  } finally {
    closeSync(fd);
  }
}

// Имена задаёт только диспетчер. Не читаем и не удаляем посторонние файлы и ссылки.
function logIds(dataDir) {
  try {
    return readdirSync(directory(dataDir), { withFileTypes: true })
      .filter((entry) => entry.isFile() && /^migrate-\d{13}\.log$/.test(entry.name))
      .map((entry) => entry.name.slice(8, -4)).sort().reverse();
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

// Старые пути — дополнительные имена тех же файлов на томе /data. При ротации
// убираем и эти имена, иначе самый старый журнал продолжал бы занимать место.
function pointsTo(alias, file) {
  const a = statSync(alias, { throwIfNoEntry: false, bigint: true });
  if (!a) return false;
  const b = statSync(file, { bigint: true });
  return a.dev === b.dev && a.ino === b.ino;
}

function pointTo(alias, file) {
  if (pointsTo(alias, file)) return;
  const tmp = `${alias}.${process.pid}.next`;
  linkSync(file, tmp);
  try {
    renameSync(tmp, alias);
  } catch (err) {
    unlinkSync(tmp);
    throw err;
  }
}

function removeLog(dataDir, id) {
  const file = pathFor(dataDir, id);
  for (const alias of [current(dataDir), failure(dataDir)]) {
    if (pointsTo(alias, file)) unlinkSync(alias);
  }
  unlinkSync(file);
}

// Не передаём в журнал параметры команд SSH, stdin, содержимое архивов или окружение.
// Сообщения хостера и журналы Docker дополнительно очищаем перед записью.
function createMigrationLog(config, now = Date.now, warn = console.error) {
  const { dataDir } = config;
  let id = null;
  let warned = false;
  const secrets = new Set();
  function hide(value) {
    if (typeof value !== 'string' || !value) return;
    secrets.add(value);
    secrets.add(encodeURIComponent(value.toWellFormed()));
  }
  hide(config.zomro?.password);
  hide(config.aeza?.key);
  hide(config.telegram?.token);

  function redact(value) {
    let text = String(value).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
    for (const secret of secrets) {
      if (secret.length >= 4) text = text.replaceAll(secret, '[скрыто]');
      else text = text.replaceAll(secret, (match, pos, str) =>
        /[\w]/.test(str[pos - 1] ?? '') || /[\w]/.test(str[pos + match.length] ?? '') ? match : '[скрыто]');
    }
    return text
      .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi, '[закрытый ключ скрыт]')
      .replace(/AGE-SECRET-KEY-[\w-]+|\d{6,}:[\w-]{20,}|\b(?:vpn|vless|ss|trojan):\/\/\S+/gi, '[скрыто]')
      .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1[скрыто]@')
      .replace(/(\b(?:authorization|cookie|set-cookie)\s*:\s*)[^\n]*/gi, '$1[скрыто]')
      .replace(/((?:\b[\w-]*(?:password|passwd|token|secret(?:[_-]?key)?|api[_-]?key|private[_-]?key|encryption_key|authinfo)|SSHPASS|пароль)["']?[ \t]*[:=][ \t]*)[^\n]*/gi, '$1[скрыто]');
  }

  // Не запускаем откат рабочего VPS из-за недоступного журнала.
  function safe(action) {
    try {
      action();
    } catch (err) {
      if (!warned) warn(`Не удалось записать журнал переезда (${err.code ?? 'ошибка записи'})`);
      warned = true;
    }
  }

  function write(message, timestamp = true) {
    if (!id) return;
    safe(() => {
      // Без O_CREAT: запоздалое сообщение не возродит удалённый журнал.
      const prefix = timestamp ? `[${new Date(now()).toISOString()}] ` : '';
      appendFileSync(pathFor(dataDir, id), `${prefix}${redact(message)}\n`, {
        flag: constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW
      });
    });
  }

  function failed() {
    if (id) safe(() => pointTo(failure(dataDir), pathFor(dataDir, id)));
  }

  // Сохраняем обе стороны вывода по мере поступления, в том числе при обрыве
  // посреди restore.sh. Содержимое команды и передаваемые файлы здесь не нужны.
  async function ssh(what, server, execute) {
    hide(server.password);
    const operation = `${what} на ${server.ip}`;
    write(`SSH — ${operation}`);
    const streamed = new Set();
    const privateKey = new Set();
    let previousStream;
    const onLine = (stream, line) => {
      streamed.add(stream);
      if (/-----BEGIN [^-]*PRIVATE KEY-----/i.test(line)) privateKey.add(stream);
      if (privateKey.has(stream)) {
        if (/-----END [^-]*PRIVATE KEY-----/i.test(line)) privateKey.delete(stream);
        return;
      }
      // Префикс только при смене потока, чтобы стеки и многострочные ошибки читались целиком.
      if (stream !== previousStream) write(`SSH ${stream}`);
      previousStream = stream;
      write(line, false);
    };
    const res = await execute(onLine);
    // При ошибке запуска дочернего процесса потоков ещё нет.
    for (const stream of ['stdout', 'stderr']) {
      if (!streamed.has(stream) && res[stream]?.length) {
        for (const line of String(res[stream]).trimEnd().split(/\r?\n/)) onLine(stream, line);
      }
    }
    write(`${operation}: код ${res.code}${res.timedOut ? ' (не уложилось во время)' : ''}`);
    return res;
  }

  // Вызывается после захвата migration.lock и проверки актуальности плановой смены.
  function start(label, previousId) {
    id = null;
    warned = false;
    safe(() => {
      prepareDirectory(dataDir);
      const ids = logIds(dataDir);
      if (ids.includes(previousId)) {
        id = previousId;
      } else {
        // Монотонный номер даже при двух стартах в одну миллисекунду или переводе часов.
        const next = String(Math.max(now(), Number(ids[0] ?? 0) + 1)).padStart(13, '0');
        if (!/^\d{13}$/.test(next)) throw new Error('некорректное время');
        // До обновления last-failure.log был отдельным файлом. Он старше всей истории.
        if (ids.length >= KEEP - 1) {
          const legacy = lstatSync(failure(dataDir), { throwIfNoEntry: false });
          if (legacy?.isFile() && legacy.nlink === 1) unlinkSync(failure(dataDir));
        }
        for (const old of ids.slice(KEEP - 1)) removeLog(dataDir, old);
        writeFileSync(pathFor(dataDir, next), '', { flag: 'wx', mode: 0o600 });
        id = next;
      }
      pointTo(current(dataDir), pathFor(dataDir, id));
    });
    write(label);
    return id;
  }

  // Остановка процесса или отмена ожидания из другого процесса диспетчера.
  function event(logId, message, isFailure) {
    if (!/^\d{13}$/.test(logId ?? '')) return;
    safe(() => {
      if (!logIds(dataDir).includes(logId)) return;
      id = logId;
      write(message);
      if (isFailure) failed();
      id = null;
    });
  }

  return { start, write, hide, redact, failed, ssh, event, active: () => id !== null, stop: () => { id = null; } };
}

function migrationEvent(config, now, id, message, failed = false) {
  createMigrationLog(config, now).event(id, message, failed);
}

// В списке нужны только первая и последняя строки, даже при длинном выводе Docker.
function summary(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const { size } = fstatSync(fd);
    const buffer = Buffer.alloc(Math.min(size, 2048));
    const line = (offset, index) => {
      const n = readSync(fd, buffer, 0, buffer.length, offset);
      return buffer.toString('utf8', 0, n).trim().split('\n').at(index).slice(0, 180);
    };
    const first = line(0, 0);
    const last = line(size - buffer.length, -1);
    return first === last ? first : `${first}\n   ${last}`;
  } finally {
    closeSync(fd);
  }
}

function showMigrationLogs(dataDir, number, out) {
  const ids = logIds(dataDir);
  if (number === undefined) {
    if (!ids.length) out('Журналов переездов пока нет.');
    ids.forEach((id, i) => out(`${i + 1}. ${summary(pathFor(dataDir, id))}`));
    return 0;
  }
  if (!/^(?:[1-9]|10)$/.test(number) || !ids[Number(number) - 1]) {
    out('Нет такого журнала. Посмотрите список командой migrate-logs.');
    return 2;
  }
  out(readFileSync(pathFor(dataDir, ids[Number(number) - 1]), {
    flag: constants.O_RDONLY | constants.O_NOFOLLOW, encoding: 'utf8'
  }).trimEnd());
  return 0;
}

export { createMigrationLog, migrationEvent, showMigrationLogs };
