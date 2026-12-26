import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { msk, schedule } from './schedule.js';
import { migrationEvent } from './migrationLog.js';

const rotationAnchor = (state) => state.get('rotation')?.lastAt ?? state.get('startedAt');

function earlyFinishDue(config, result, now) {
  return config.emergency?.enabled && result?.status === 'down' && !result.selfOfflineAt &&
    Number.isFinite(result.since) && now - result.since >= config.emergency.afterMin * 60000;
}

function rotationKey(config, state) {
  const { everyDays, at, overlapHours, intervalHours } = config.rotation;
  if (intervalHours) return [rotationAnchor(state), 'hours', intervalHours, overlapHours].join('/');
  return [rotationAnchor(state), everyDays, at, overlapHours].join('/');
}

function createPlannedRotation({ config, state, storage, orders, start, notify, currentIp = () => null, now = Date.now, log = console, billing }) {
  const lock = join(config.dataDir, 'migration.lock');
  let running = false;
  const status = () => storage.get('job');
  const samePlan = (job) => job?.key === rotationKey(config, state);
  const needsAttention = () => {
    const job = status();
    return (job?.phase === 'needs-check' && job.anchor === rotationAnchor(state)) || Boolean(state.get('migration')?.needsCheck);
  };
  const timetable = () => {
    const job = status();
    const rotation = state.get('rotation');
    const paidUntil = billing?.currentExpiry(rotation, currentIp()) ?? rotation?.server?.paidUntil ?? null;
    const stopped = job?.phase === 'failed' || (config.rotation.intervalHours && job?.phase === 'cancelled');
    return schedule({ config, state, now: now(), paidUntil, after: stopped && samePlan(job) ? job.at : undefined });
  };

  function launch(stage, job) {
    storage.set('job', { ...job, phase: stage === 'prepare' ? 'preparing' : 'finishing' });
    running = true;
    // Долгая сборка и перенос идут отдельно от цикла мониторинга.
    Promise.resolve().then(() => start({ stage, at: job.at })).catch((err) => {
      log.error?.(`Плановая смена: ${err.message}`);
    }).finally(() => { running = false; });
  }

  function isServing(provider, server) {
    const active = state.get('rotation')?.server;
    return (active?.id === server.id && active.provider === provider) ||
      Boolean(server.ip && (server.ip === active?.ip || server.ip === currentIp()));
  }

  function protects(provider, server) {
    if (isServing(provider, server)) return true;
    const job = status();
    const migration = state.get('migration');
    if (server.ip && server.ip === migration?.oldIp && (migration.needsCheck || existsSync(lock))) return true;
    if (migration?.provider === provider && migration.server === server.name &&
        (existsSync(lock) || migration.needsCheck || ['freeze', 'finish', 'verify'].includes(migration.phase))) return true;
    if (job?.oldIp && job.oldIp === server.ip && ['prepared', 'finishing', 'needs-check'].includes(job.phase)) return true;
    return job?.server?.provider === provider && job.server.id === server.id &&
      ['prepared', 'finishing', 'needs-check'].includes(job.phase);
  }

  // true — этот цикл уже занят переездом. Между запуском процесса и
  // появлением migration.lock аварийная ветка не должна успеть купить VPS.
  async function tick(result) {
    if (running || existsSync(lock)) return true;
    const job = status();
    if (job?.phase === 'preparing' || job?.phase === 'finishing') {
      // После остановки процесса между командами нельзя повторять запрос, который мог выполниться.
      const current = state.get('rotation')?.server;
      const finished = job.server && current?.id === job.server.id && current.provider === job.server.provider;
      if (finished) storage.set('job', { ...job, phase: 'done' });
      else if (job.phase === 'finishing' && !job.freezeStarted) storage.set('job', { ...job, phase: 'prepared' });
      else {
        const phase = job.freezeStarted ? 'needs-check' : 'failed';
        storage.set('job', { ...job, phase, error: 'процесс прервался' });
        migrationEvent(config, now, job.logId, '✗ Плановая смена прервалась', true);
        await notify(`⚠️ Плановая смена прервалась.${job.freezeStarted ? ' Проверьте старый и новый VPS и записи DNS. Оба VPS сохранены.' : ' Старый сервер продолжает работать. Следующая попытка — по расписанию.'}`);
      }
      return true;
    }
    if (needsAttention()) return true;
    if (job?.phase === 'prepared') {
      const expired = now() >= job.expiresAt;
      if (expired || !config.rotation.enabled || !samePlan(job) || !config.autoProviders.includes(job.server.provider)) {
        const { provider, id, name } = job.server;
        const serving = isServing(provider, job.server);
        if (!serving) orders.enqueue({ provider, id, name, paidUntil: job.server.paidUntil });
        orders.done(name);
        storage.set('job', { ...job, phase: 'cancelled' });
        const reason = expired ? 'истекло время ожидания переключения' : 'расписание, хостер или рабочий сервер изменились';
        migrationEvent(config, now, job.logId, `Плановая смена отменена — ${reason}. ${serving ? 'VPS уже используется и сохранён.' : 'VPS поставлен в очередь на удаление.'}`);
        await notify(`ℹ️ Плановая смена отменена: ${reason}. ${serving ? 'VPS уже используется и сохранён.' : 'Подготовленный VPS поставлен в очередь на удаление.'}`);
      } else if ((result?.status === 'up' || result?.status === 'down') &&
          (now() >= job.at || earlyFinishDue(config, result, now()))) {
        // Сохраняем исходное время слота. Ранний запуск работник перепроверит
        // по тому же эпизоду недоступности, уже под замком переезда.
        launch('finish', { ...job, outageSince: result.status === 'down' ? result.since : null });
      }
      return true;
    }
    if (!config.rotation.enabled || result?.status !== 'up' || !config.autoProviders.length) return false;
    const timetableNow = timetable();
    if (now() >= timetableNow.orderAt) {
      launch('prepare', { at: Math.max(timetableNow.next, now()), anchor: rotationAnchor(state), key: rotationKey(config, state) });
      return true;
    }
    return false;
  }

  return { tick, status, timetable, protects, needsAttention };
}

export { createPlannedRotation, rotationKey, earlyFinishDue };
