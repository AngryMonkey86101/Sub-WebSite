import type { Reading, Snapshot, Metrics } from './contract';

const now = Date.now(), m = 60_000, h = 60 * m;
const ago = (hours: number) => now - hours * h;
const snapshot: Snapshot = {
  v: 1, portal: 'portal.nomad.example',
  monitor: { status: 'up', checkedAt: now - 13_000, offline: null, ip: '198.51.100.41', interval: m },
  active: { provider: 'zomro', id: '9000018', ip: '198.51.100.41' },
  backup: { at: now - 24 * m, size: 57344, interval: h, failed: false },
  balance: { amount: 4.28, currency: 'EUR', low: false, at: now - 36 * m, failed: false },
  schedule: { enabled: true, hours: 20, days: 3, time: '04:00', overlap: 1, last: ago(18),
    next: ago(-2), order: ago(-1), paid: ago(-5), emergency: true, after: 15, providers: ['zomro', 'aeza'] },
  migration: { phase: 'done', at: ago(18), kind: 'Плановый', order: 1, tariff: '7864',
    ip: '198.51.100.41', attention: false, planned: 'done', plannedAt: ago(18) },
  tariff: '7864', dc: '17', count: 1, queueCount: 1,
  entries: [{ provider: 'zomro', id: '9000014', purpose: 'manual', until: ago(37), paid: ago(14),
    requested: null, building: true }],
  history: [18, 38, 58, 78].map((n, i) => ({
    id: String(ago(n + 1)), kind: i === 1 ? 'Ручной' : 'Плановый', shortened: false,
    events: ['Заказ 1 из 2','Этап building','Этап ssh','Этап prepared','Этап freeze',
      'Этап finish','Проверка из РФ пройдена','Получен новый бэкап','Переезд завершён'].map((title, j) => ({
        at: ago(n) - [60,59,57,51,3,2,1,0.5,0][j] * m, title
      }))
  }))
};
function sample(cpu: number, ram: number, memory: number, disk: number, used: number, uptime: number): Metrics {
  return { at: now, cpu, ram: ram * 1048576, available: ram * 1048576 * (1 - memory),
    disk: disk * 1048576, used: disk * 1048576 * used, uptime };
}
export const demo: { dispatcher: Reading; vpn: Reading } = {
  dispatcher: { host: '192.0.2.18', metrics: sample(14, 2, .38, 30, .27, 1570000), snapshot },
  vpn: { host: '198.51.100.41', metrics: sample(32, 4, .56, 60, .41, 68400) }
};
export function samples(vpn: boolean) {
  const values = vpn ? [14,18,16,24,17,20,29,25,24,17,25,27,22,29,36,45,38,32,31,38,29,27,23,26,34,32]
    : [8,7,10,9,15,12,10,11,8,7,13,16,9,10,13,20,23,14,9,11,7,10,16,9,13,14];
  return values.map((cpu, i) => ({ cpu, at: now - (values.length - 1 - i) * 30000 }));
}
