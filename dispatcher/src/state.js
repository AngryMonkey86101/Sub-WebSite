import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const held = new Set();

// SQLite синхронизирует чтение с изменением JSON между процессами. Сами файлы состояния
// остаются пригодны для чтения предыдущим образом. Внешняя операция и входящие в неё записи
// состояния могут пользоваться одним синхронным захватом.
function withStateLock(dataDir, change) {
  const path = resolve(dataDir, '.state-lock.sqlite');
  if (held.has(path)) return change();
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    held.add(path);
    return change();
  } finally {
    held.delete(path);
    db.close();
  }
}

function createState(dataDir, filename = 'state.json') {
  const file = join(dataDir, filename);
  const load = () => {
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`Неверный формат состояния ${filename}`);
      return data;
    } catch (err) {
      if (err.code === 'ENOENT') return {};
      throw err;
    }
  };

  function update(key, change) {
    return withStateLock(dataDir, () => {
      const data = load();
      const value = change(data[key] ?? null);
      data[key] = value;
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, file);
      return value;
    });
  }

  return {
    get: (key) => load()[key] ?? null,
    set: (key, value) => update(key, () => value),
    update
  };
}

export { createState, withStateLock };
