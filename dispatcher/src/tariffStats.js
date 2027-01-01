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
  const successful = t => validTariff(t) && findRow(data.rows, t)?.successes > 0;
  const { preferred, lastSuccess } = data;
  if (preferred !== null && (!successful(preferred) || !id(preferred.configured))) return false;
  return lastSuccess == null || successful(lastSuccess);
}

// Пишет только процесс переезда под migration.lock. CLI читает тот же файл
// без изменения сроков. Срок проверяется и после перезапуска, без таймера.
function createTariffStats(dataDir, now = Date.now) {
  const file = join(dataDir, 'zomro-tariffs.json');
  function read() {
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      if (validStats(data)) {
        // Старый preferred остаётся только историей. При следующей записи обнуляем
        // его и для старых версий диспетчера на случай отката.
        const last = data.lastSuccess ?? data.preferred;
        return { rows: data.rows, preferred: null, lastSuccess: last && { datacenter: last.datacenter, pricelist: last.pricelist } };
      }
    } catch (err) {
      if (err.code === 'ENOENT') return { rows: [], preferred: null, lastSuccess: null };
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
    const { rows, lastSuccess } = read();
    const at = now();
    const blocked = new Map(rows.filter(t => t.datacenter === settings?.datacenter && t.blockedUntil > at)
      .map(t => [t.pricelist, t.blockedUntil]));
    return {
      rows: rows.map(t => ({ ...t, blockedUntil: t.blockedUntil > at ? t.blockedUntil : 0 })),
      blocked,
      lastSuccess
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

  // Отмечаем успешный переезд только после проверки портала на новом IP.
  function markSuccessful({ datacenter, pricelist }) {
    const data = read();
    const row = findRow(data.rows, { datacenter, pricelist });
    if (!row?.successes || row.blockedUntil > now()) return false;
    data.lastSuccess = { datacenter, pricelist };
    save(data);
    return true;
  }

  return { snapshot, built: record, failed: t => record(t, null), markSuccessful };
}

function showTariffStats({ dataDir, zomro }, out, now) {
  const { rows, lastSuccess } = createTariffStats(dataDir, now).snapshot(zomro);
  out('Zomro — статистика сборок при переездах');
  if (zomro) out(`Тариф из настроек — ${zomro.pricelist}, ДЦ ${zomro.datacenter}. Проверяем первым, если нет блокировки.`);
  if (lastSuccess) out(`Последний успешный переезд — тариф ${lastSuccess.pricelist}, ДЦ ${lastSuccess.datacenter}. На выбор тарифа не влияет.`);
  if (!rows.length) out('Пока нет завершённых сборок.');
  for (const t of rows.sort((a, b) => a.datacenter - b.datacenter || a.pricelist - b.pricelist)) {
    const seconds = t.successes ? Math.round(t.totalMs / t.successes / 1000) : null;
    const avg = seconds === null ? '—' : `${Math.floor(seconds / 60)} мин ${seconds % 60} с`;
    const status = t.blockedUntil ? `исключён до ${msk(t.blockedUntil)}` : 'без блокировки';
    out(`ДЦ ${t.datacenter}, тариф ${t.pricelist} — успешно ${t.successes}, неудачно ${t.failures}, среднее время успешной сборки ${avg}, ${status}`);
  }
  return 0;
}

export { createTariffStats, showTariffStats };
