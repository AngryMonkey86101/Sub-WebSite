import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBackups } from '../src/backups.js';
import { createState } from '../src/state.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dispatcher-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('состояние: параллельные процессы сохраняют независимые поля и атомарно увеличивают общий счётчик', async (t) => {
  const dir = fixture(t);
  const file = join(dir, 'state.json');
  writeFileSync(file, '{"legacy":{"phase":"prepared"}}\n');
  const moduleUrl = new URL('../src/state.js', import.meta.url).href;
  const script = `
    import { createState } from ${JSON.stringify(moduleUrl)};
    const [dir, key] = process.argv.slice(1);
    const state = createState(dir);
    for (let i = 1; i <= 30; i++) {
      state.set(key, i);
      state.update('counter', (value) => (value ?? 0) + 1);
    }
  `;
  await Promise.all(Array.from({ length: 4 }, (_, index) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', script, dir, `writer${index}`]);
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error(stderr || `Код ${code}`)));
  })));
  const state = createState(dir);
  assert.equal(state.get('counter'), 120);
  for (let i = 0; i < 4; i++) assert.equal(state.get(`writer${i}`), 30);
  assert.deepEqual(state.get('legacy'), { phase: 'prepared' });
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).counter, 120);
});

test('состояние: ошибка разбора сохраняет исходный файл вместо записи пустого состояния', (t) => {
  const dir = fixture(t);
  const file = join(dir, 'handover.json');
  writeFileSync(file, '{"pending":');
  const state = createState(dir, 'handover.json');
  assert.throws(() => state.get('pending'), SyntaxError);
  assert.throws(() => state.set('pending', null), SyntaxError);
  assert.equal(readFileSync(file, 'utf8'), '{"pending":');
});

test('бэкап: дата создания берётся из имени, некорректная дата остаётся неизвестной', (t) => {
  const dataDir = fixture(t);
  const dir = join(dataDir, 'backups');
  mkdirSync(dir);
  const backups = createBackups({ config: { dataDir, ssh: { port: 22 }, portalHost: 'portal.example' } });
  writeFileSync(join(dir, 'family-vpn-2026-11-29-0500.tar.gz.age'), 'fixture');
  assert.equal(backups.latest().createdAt, Date.UTC(2026, 10, 29, 5));
  writeFileSync(join(dir, 'family-vpn-2026-11-31-0500.tar.gz.age'), 'invalid');
  assert.equal(backups.latest().createdAt, null);
});
