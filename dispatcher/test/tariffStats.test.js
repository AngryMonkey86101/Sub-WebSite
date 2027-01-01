import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTariffStats } from '../src/tariffStats.js';
import { main } from '../src/cli.js';

const day = 24 * 3600000;
const configured = { datacenter: '17', pricelist: '7920' };
const fallback = { datacenter: '17', pricelist: '7864' };

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tariff-stats-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  let time = Date.UTC(2026, 11, 25, 2, 35, 45);
  const now = () => time;
  const open = () => createTariffStats(dir, now);
  const cli = async () => {
    const lines = [];
    const code = await main(['tariff-stats'], {
      env: { DATA_DIR: dir, PORTAL_HOST: 'test.example.org', ZOMRO_USER: 'demo', ZOMRO_PASSWORD: 'hidden', ZOMRO_PRICELIST: '7920' },
      deps: { now, fetch: () => assert.fail('статистика не обращается к хостеру') }, out: line => lines.push(line)
    });
    assert.equal(code, 0);
    return lines.join('\n');
  };
  return { file: join(dir, 'zomro-tariffs.json'), open, now, advance: ms => { time += ms; }, cli };
}

test('статистика Zomro: точная граница 24 часов, перезапуск, другой ДЦ и явная смена настройки', t => {
  const w = setup(t);
  const until = w.now() + day;
  w.open().failed(configured);
  w.open().built(fallback, 215000);
  assert.equal(w.open().snapshot(configured).lastSuccess, null);
  w.open().markSuccessful(fallback);
  w.advance(day - 1);
  assert.equal(w.open().snapshot(configured).blocked.get('7920'), until);
  assert.deepEqual(w.open().snapshot(configured).lastSuccess, fallback);
  assert.deepEqual(w.open().snapshot({ ...configured, pricelist: '8100' }).lastSuccess, fallback);
  const other = w.open().snapshot({ ...configured, datacenter: '19' });
  assert.equal(other.blocked.size, 0);
  assert.deepEqual(other.lastSuccess, fallback);
  w.advance(1);
  assert.equal(w.open().snapshot(configured).blocked.size, 0);
  assert.deepEqual(w.open().snapshot(configured).lastSuccess, fallback);
  w.open().failed(fallback);
  assert.deepEqual(w.open().snapshot(configured).lastSuccess, fallback);
  assert.equal(w.open().snapshot(configured).blocked.get('7864'), w.now() + day);
  assert.equal(w.open().markSuccessful(fallback), false);
});

test('старый приоритет читается как история, блокировки и результаты сборок сохраняются при обновлении', async t => {
  const w = setup(t);
  const until = w.now() + day;
  const legacy = JSON.stringify({ preferred: { ...fallback, configured: '7920' }, rows: [
    { ...configured, successes: 0, failures: 1, totalMs: 0, blockedUntil: until },
    { ...fallback, successes: 1, failures: 0, totalMs: 215000, blockedUntil: 0 }
  ] });
  writeFileSync(w.file, legacy);
  const output = await w.cli();
  assert.match(output, /Тариф из настроек — 7920, ДЦ 17/);
  assert.match(output, /Последний успешный переезд — тариф 7864, ДЦ 17/);
  assert.equal(readFileSync(w.file, 'utf8'), legacy);
  w.open().built(fallback, 45000);
  const saved = JSON.parse(readFileSync(w.file, 'utf8'));
  assert.equal(saved.preferred, null);
  assert.deepEqual(saved.lastSuccess, fallback);
  assert.equal(w.open().snapshot(configured).blocked.get('7920'), until);
  assert.equal(saved.rows[1].totalMs, 260000);
});

test('tariff-stats: среднее по успешным сборкам, причина пропуска и автоснятие без записи из CLI', async t => {
  const w = setup(t);
  assert.match(await w.cli(), /Пока нет/);
  const stats = w.open();
  stats.built(fallback, 215000);
  stats.built(fallback, 145000);
  stats.failed(fallback);
  stats.failed(configured);
  const saved = readFileSync(w.file, 'utf8');
  const output = await w.cli();
  assert.match(output, /ДЦ 17, тариф 7864 — успешно 2, неудачно 1, среднее время успешной сборки 3 мин 0 с, исключён до 26\.12 05:35 МСК/);
  assert.match(output, /тариф 7920 — успешно 0, неудачно 1, среднее время успешной сборки —/);
  w.advance(day);
  assert.doesNotMatch(await w.cli(), /исключён до/);
  assert.equal(readFileSync(w.file, 'utf8'), saved);
  stats.built(fallback, 30000);
  stats.markSuccessful(fallback);
  assert.match(await w.cli(), /тариф 7864 — успешно 3, неудачно 1, среднее время успешной сборки 2 мин 10 с, без блокировки/);
});

test('повреждённую статистику не затираем и не выдаём пустой список блокировок', t => {
  const w = setup(t);
  for (const raw of ['{', '{"rows":[{}],"preferred":null}', '{"rows":[],"preferred":{"pricelist":"invalid"}}']) {
    writeFileSync(w.file, raw);
    assert.throws(() => w.open().snapshot(configured), /zomro-tariffs.json/);
    assert.throws(() => w.open().failed(configured), /zomro-tariffs.json/);
    assert.equal(readFileSync(w.file, 'utf8'), raw);
  }
});
