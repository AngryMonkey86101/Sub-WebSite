import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMigrationLog, migrationEvent } from '../src/migrationLog.js';
import { createState } from '../src/state.js';
import { abandonMigration } from '../src/hang.js';
import { main } from '../src/cli.js';
import { run } from '../src/run.js';

const now = () => Date.UTC(2026, 11, 15, 2, 0);
const read = (file) => readFileSync(file, 'utf8');

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'migration-history-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const dir = join(dataDir, 'migration', 'history');
  const file = (id) => join(dir, 'migrate-' + id + '.log');
  const cli = async (...argv) => {
    const lines = [];
    const code = await main(['migrate-logs', ...argv], { env: { DATA_DIR: dataDir }, out: (s) => lines.push(s) });
    return { code, text: lines.join('\n') };
  };
  return { dataDir, dir, file, cli, latest: join(dataDir, 'migrate.log'), failed: join(dataDir, 'migration', 'last-failure.log') };
}

test('история: до 10 переездов на диске, запуск 11-го убирает старейший вместе со ссылкой на ошибку', async (t) => {
  const f = fixture(t);
  assert.match((await f.cli()).text, /пока нет/);
  mkdirSync(f.dir, { recursive: true });
  if (process.platform !== 'win32') chmodSync(f.dir, 0o755);
  const other = join(f.dir, 'notes.log');
  writeFileSync(other, 'чужой файл');
  const ids = [];
  for (let i = 1; i <= 12; i++) {
    // Разные процессы, часы стоят или переведены назад.
    const journal = createMigrationLog(f, () => now() - i);
    const id = journal.start('Переезд №' + i);
    ids.push(id);
    assert.equal(readdirSync(f.dir).filter((n) => n.startsWith('migrate-')).length, Math.min(10, i));
    assert.equal(statSync(f.latest, { bigint: true }).ino, statSync(f.file(id), { bigint: true }).ino);
    journal.write('результат №' + i);
    if (i === 1) journal.failed();
    assert.equal(existsSync(f.failed), i <= 10);
    if (i <= 10) assert.equal(read(f.failed), read(f.file(ids[0])));
    journal.stop();
    journal.write('запоздалое сообщение');
  }
  migrationEvent(f, now, ids[0], 'поздняя ошибка', true);
  assert.ok(ids.slice(0, 2).every((id) => !existsSync(f.file(id))));
  assert.ok(ids.slice(2).every((id) => existsSync(f.file(id))));
  assert.equal(read(other), 'чужой файл');
  assert.equal(read(f.latest), read(f.file(ids.at(-1))));
  assert.doesNotMatch(read(f.latest), /запоздалое/);
  if (process.platform !== 'win32') {
    assert.equal(statSync(f.latest).mode & 0o777, 0o600);
    assert.equal(statSync(f.dir).mode & 0o777, 0o700);
  }
  const list = await f.cli();
  assert.equal(list.code, 0);
  assert.match(list.text, /^1\. .*Переезд №12\n[\s\S]*10\. .*Переезд №3\n/);
  assert.equal((await f.cli('1')).text, read(f.latest).trimEnd());
  assert.match((await f.cli('10')).text, /результат №3$/);
  for (const n of ['0', '11', '../migrate.log']) assert.equal((await f.cli(n)).code, 2);
});

test('история: отдельный last-failure.log от старой версии хранится до десятого нового переезда', (t) => {
  const f = fixture(t);
  mkdirSync(join(f.dataDir, 'migration'));
  writeFileSync(f.failed, 'старый сбой');
  for (let i = 1; i <= 10; i++) {
    createMigrationLog(f, now).start('Переезд №' + i);
    assert.equal(existsSync(f.failed), i < 10);
  }
});

test('история: полный stdout и stderr без повтора, ключей, паролей и входных данных', async (t) => {
  const f = fixture(t);
  const journal = createMigrationLog({
    ...f, zomro: { password: 'pass@123' }, aeza: { key: 'secretCloud' }, telegram: { token: 'secretBot' }
  }, now);
  journal.start('Переезд аварийный');
  const server = { ip: '192.0.2.1', password: 'secretRoot' };
  const result = await journal.ssh('проверка', server, (onLine) => run(process.execPath, ['-e', [
    "console.log('начало pass%40123 secretCloud secretBot secretRoot pass@123')",
    "console.log('-----BEGIN OPENSSH PRIVATE KEY-----\\nPRIVATE-DATA\\n-----END OPENSSH PRIVATE KEY-----')",
    "console.error('https://duckdns.org/update?token=hiddenDuck')",
    "console.error('AGE-SECRET-KEY-1HIDDEN')",
    "console.error('AGE-SECRET-KEY-PQ-1HIDDEN')",
    "console.error('YOOKASSA_SECRET_KEY=HIDDEN')",
    "process.stdout.write('конец без перевода строки')",
    "process.stderr.write('ошибка сборки')",
    'process.exitCode = 1'
  ].join(';')], { input: 'ARCHIVE-DATA', onLine }));
  assert.equal(result.code, 1);
  assert.match(result.stdout.toString(), /PRIVATE-DATA/);
  const log = read(f.latest);
  assert.match(log, /^\[2026-12-15T02:00:00.000Z\] Переезд аварийный/);
  assert.match(log, /SSH stdout/);
  assert.match(log, /SSH stderr/);
  assert.match(log, /проверка на 192\.0\.2\.1: код 1/);
  for (const line of ['начало', 'конец без перевода строки', 'ошибка сборки']) {
    assert.equal(log.split(line).length, 2);
  }
  assert.doesNotMatch(log, /pass@123|pass%40123|secretCloud|secretBot|secretRoot|hiddenDuck|HIDDEN|PRIVATE-DATA|ARCHIVE-DATA/);
});

test('история: диспетчер дописывает причину остановки при обнаружении брошенного замка', (t) => {
  const f = fixture(t);
  const state = createState(f.dataDir);
  const logId = createMigrationLog(f, now).start('Переезд по команде');
  state.set('migration', { phase: 'building', logId });
  writeFileSync(join(f.dataDir, 'migration.lock'), '{}');
  abandonMigration({ config: f, state, now }, 'прерван при сборке');
  assert.match(read(f.latest), /Переезд прерван при сборке/);
  assert.equal(read(f.failed), read(f.latest));
  assert.equal(readdirSync(f.dir).length, 1);
});

test('история: ошибка записи не прерывает переезд и не затирает другие файлы', async (t) => {
  const f = fixture(t);
  mkdirSync(join(f.dataDir, 'migration'));
  writeFileSync(f.dir, 'занято');
  const warnings = [];
  const journal = createMigrationLog(f, now, (message) => warnings.push(message));
  assert.equal(journal.start('Переезд'), null);
  const res = await journal.ssh('проверка', { ip: '192.0.2.2' }, async () => ({ code: 0, stdout: 'готово' }));
  assert.equal(res.code, 0);
  assert.equal(warnings.length, 1);
  assert.equal(read(f.dir), 'занято');
});
