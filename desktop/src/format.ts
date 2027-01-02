import type { Snapshot } from './contract';
const fmt = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit'
});
const clock = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', timeStyle: 'medium' });
export function stamp(t: number | null | undefined) { return t ? fmt.format(t) : '—'; }
export function time(t: number) { return clock.format(t); }
export function duration(seconds: number) {
  const days = Math.floor(seconds/86400), hours = Math.floor(seconds/3600)%24, mins = Math.floor(seconds/60)%60;
  return days ? days+' д '+hours+' ч' : hours ? hours+' ч '+mins+' мин' : mins+' мин';
}
export const phaseNames: Record<string,string> = {
  start:'Начало', building:'Сборка VPS', ssh:'Проверка SSH', preparing:'Подготовка', prepare:'Подготовка',
  prepared:'Сервер подготовлен', freeze:'Заморозка', finish:'Перенос', finishing:'Перенос',
  verify:'Проверка', done:'Завершён', failed:'Не удался', cancelled:'Отменён', 'needs-check':'Нужна проверка'
};
export const stage = (phase: string | null) => phase && phaseNames[phase] || 'Нет данных';
export function health(s: Snapshot, now: number, stale: boolean) {
  const m = s.monitor;
  if (stale) return 'Нет связи';
  const checked = Math.max(m.checkedAt ?? 0, m.offline ?? 0);
  if (!checked) return 'Нет данных';
  if (now - checked > m.interval * 2) return 'Устарело';
  if (m.offline) return 'Нет сети у VPS';
  if (['freeze','finish','verify'].includes(s.migration.phase ?? '')) return 'Переезд';
  return m.status === 'up' ? 'Доступен' : m.status === 'down' ? 'Недоступен' : 'Нет данных';
}
