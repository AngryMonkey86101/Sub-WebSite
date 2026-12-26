import { MINUTE } from './config.js';

// Работает независимо от долгих резервных копий и частоты опроса портала.
// Только один проход за раз. API хостера не опрашивается ежеминутно без нужды.
export function createMaintenance({ config, state, orders, planned, monitor, resolve, clouds, notify, now, log }) {
  const { billing } = orders;
  let busy = false;
  let last = -Infinity;

  async function canRemove(provider, server, entry = {}) {
    if (planned.protects(provider, server)) return false;
    if (planned.needsAttention() && (entry.purpose === 'old' || server.ip)) return false;
    if (!server.ip && entry.purpose !== 'old') return true;
    const rotation = state.get('rotation');
    const vpnHost = rotation?.vpnHost ?? entry.replacement?.vpnHost;
    try {
      const portal = (await resolve(config.portalHost)).address;
      if (!portal || portal === server.ip) return false;
      const vpn = vpnHost ? (await resolve(vpnHost)).address : null;
      if (vpnHost && (!vpn || vpn === server.ip)) return false;
      if (entry.purpose === 'old') {
        // Если со времени постановки в очередь произошёл ещё один переезд,
        // подтверждаем последний рабочий VPS. При сомнении оставляем оба.
        const active = rotation?.server;
        if (!active?.ip || portal !== active.ip || (vpnHost && vpn !== active.ip)) return false;
        const probe = await monitor.probeServer();
        if (!probe.ok || probe.ip !== active.ip) return false;
      }
      return !planned.protects(provider, server);
    } catch {
      return false;
    }
  }

  async function tick() {
    if (busy) return;
    const entries = orders.list();
    const rotation = state.get('rotation');
    const interval = config.rotation.enabled && config.rotation.intervalHours;
    const period = billing.urgent(entries, rotation, interval) ? MINUTE : 10 * MINUTE;
    if (now() - last < period) return;
    busy = true;
    last = now();
    try {
      const observed = {};
      if (clouds.zomro && (interval || entries.some(e => e.provider === 'zomro') || rotation?.server?.provider === 'zomro')) {
        try {
          observed.zomro = await clouds.zomro.servers({ deadline: now() + 20000 });
        } catch (e) {
          log.error?.(`Проверка срока Zomro: ${e.message}`);
        }
      }
      try {
        await orders.sweep({ clouds, notify, protects: planned.protects, canRemove, log, observed, interval });
      } finally {
        // Не тревожим пользователя, если в этот же проход старый VPS исчез.
        try {
          if (clouds.zomro) await billing.observe({ servers: observed.zomro, rotation: state.get('rotation'),
            ip: monitor.status().ip, entries: orders.list(), job: planned.status(), interval, notify });
        } catch (e) {
          log.error?.(`Учёт сроков Zomro: ${e.message}`);
        }
      }
      billing.events(true);
    } finally {
      busy = false;
    }
  }
  return { tick, canRemove };
}
