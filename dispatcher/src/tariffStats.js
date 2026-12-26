import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOUR } from './config.js';
import { msk } from './schedule.js';

const BLOCK_MS = 24 * HOUR;
const id = value => typeof value === 'string' && /^\d{1,9}$/.test(value);
const validTariff = t => id(t?.datacenter) && id(t?.pricelist);
const counter = n => Number.isSafeInteger(n) && n >= 0;
const validRow = t => validTariff(t) && [t.successes, t.failures, t.totalMs, t.blockedUntil].every(counter);
const findRow = (rows, { datacenter, pricelist }) => rows.find(t => t.datacenter === datacenter && t.pricelist === pricelist);

function validStats(data) {
  if (!Array.isArray(data?.rows) || !data.rows.every(validRow)) return false;
  const { preferred } = data;
  if (preferred === null) return true;
  return validTariff(preferred) && id(preferred.configured) && findRow(data.rows, preferred)?.successes > 0;
}

// Пишет только процесс переезда под migration.lock. CLI читает тот же файл
// без изменения сроков. Срок проверяется и после перезапуска, без таймера.
function createTariffStats(dataDir, now = Date.now) {
  const file = join(dataDir, 'zomro-tariffs.json');
  function read() {
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      if (validStats(data)) return data;
    } catch (err) {
      if (err.code === 'ENOENT') return { rows: [], preferred: null };
    }
    // Повреждение файла не должно разрешать повторную оплату заблокированного тарифа.
    throw new Error('Не удалось прочитать zomro-tariffs.json. Проверьте статистику тарифов Zomro.');
  }

  function save(data) {
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, file);
  }

  function snapshot(settings) {
    const { rows, preferred } = read();
    const at = now();
    const blocked = new Map(rows.filter(t => t.datacenter === settings?.datacenter && t.blockedUntil > at)
      .map(t => [t.pricelist, t.blockedUntil]));
    const matches = preferred && preferred.datacenter === settings?.datacenter && preferred.configured === settings?.pricelist;
    return {
      rows: rows.map(t => ({ ...t, blockedUntil: t.blockedUntil > at ? t.blockedUntil : 0 })),
      blocked,
      preferred: matches && !blocked.has(preferred.pricelist) ? preferred.pricelist : null
    };
  }

  // Считаем только подтверждённые результаты сборки. Ожидание SSH и
  // восстановление портала не входят в среднее время получения active + IPv4.
  function record({ datacenter, pricelist }, durationMs) {
    if (!validTariff({ datacenter, pricelist })) throw new Error('Не определён тариф сборки Zomro');
    const data = read();
    let row = findRow(data.rows, { datacenter, pricelist });
    if (!row) {
      row = { datacenter, pricelist, successes: 0, failures: 0, totalMs: 0, blockedUntil: 0 };
      data.rows.push(row);
    }
    if (durationMs === null) {
      row.failures++;
      row.blockedUntil = now() + BLOCK_MS;
    } else {
      if (!counter(durationMs)) throw new Error('Неверное время сборки Zomro');
      row.successes++;
      row.totalMs += durationMs;
      row.blockedUntil = 0;
    }
    save(data);
    return row;
  }

  // Даже успешная сборка не меняет приоритет до переключения портала.
  function prefer({ datacenter, pricelist, configured }) {
    const data = read();
    const row = findRow(data.rows, { datacenter, pricelist });
    if (!id(configured) || !row?.successes || row.blockedUntil > now()) return false;
    data.preferred = { datacenter, pricelist, configured };
    save(data);
    return true;
  }

  return { snapshot, built: record, failed: t => record(t, null), prefer };
}

function showTariffStats({ dataDir, zomro }, out, now) {
  const { rows, preferred } = createTariffStats(dataDir, now).snapshot(zomro);
  out('Zomro — статистика сборок при переездах');
  if (!rows.length) out('Пока нет завершённых сборок.');
  for (const t of rows.sort((a, b) => a.datacenter - b.datacenter || a.pricelist - b.pricelist)) {
    const seconds = t.successes ? Math.round(t.totalMs / t.successes / 1000) : null;
    const avg = seconds === null ? '—' : `${Math.floor(seconds / 60)} мин ${seconds % 60} с`;
    const status = t.blockedUntil ? `исключён до ${msk(t.blockedUntil)}` :
      t.datacenter === zomro?.datacenter && t.pricelist === preferred ? 'проверим первым' : 'без блокировки';
    out(`ДЦ ${t.datacenter}, тариф ${t.pricelist} — успешно ${t.successes}, неудачно ${t.failures}, среднее время успешной сборки ${avg}, ${status}`);
  }
  return 0;
}

export { createTariffStats, showTariffStats };
