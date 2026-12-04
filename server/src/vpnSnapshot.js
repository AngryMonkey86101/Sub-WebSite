import { wgPeers } from './amnezia.js';

// AUTOINCREMENT сохраняет ревизию и после удаления завершённой операции. CLI и
// веб-портал видят одни и те же отметки через общий SQLite.
function vpnChanges(db) {
  const status = db.prepare(`
    SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'vpn_changes'), 0) AS revision,
           (SELECT MIN(started_at) FROM vpn_changes) AS started_at`);
  const start = db.prepare('INSERT INTO vpn_changes (started_at) VALUES (?)');
  const finish = db.prepare('DELETE FROM vpn_changes WHERE id = ?');
  const running = new Set();

  function track(fn) {
    return async (...args) => {
      const id = start.run(Date.now()).lastInsertRowid;
      const task = (async () => {
        try {
          return await fn(...args);
        } finally {
          finish.run(id);
        }
      })();
      running.add(task);
      task.then(() => running.delete(task), () => running.delete(task));
      return task;
    };
  }

  async function idle() {
    while (running.size) await Promise.allSettled([...running]);
  }

  return { status: () => status.get(), track, idle };
}

// Бэкап Amnezia включает ключи вне портала и записи клиентов, которых уже нет в
// awg0.conf. Сверяем именно пиры VPN и учёт выданных порталом ключей.
function verifyVpnSnapshot(db, server) {
  const part = server?.amneziaWg3;
  if (!part?.wgConfig || !Array.isArray(part.clients)) throw new Error('в снимке Amnezia нет конфигурации AmneziaWG');
  const peers = new Set(wgPeers(part.wgConfig));
  const present = new Set(part.clients.map((client) => client.clientId));
  const rows = db.prepare("SELECT client_id, revoked_at FROM devices WHERE protocol = 'amneziawg3'").all();
  const pending = rows.filter((row) => !row.revoked_at && !row.client_id).length;
  const missing = rows.filter((row) => !row.revoked_at && row.client_id && (!peers.has(row.client_id) || !present.has(row.client_id))).length;
  const revoked = rows.filter((row) => row.revoked_at && peers.has(row.client_id)).length;
  if (pending || missing || revoked) {
    throw new Error(`SQLite и VPN расходятся: создаются ${pending}, отсутствуют ${missing}, отозванных в VPN ${revoked}`);
  }
}

export { vpnChanges, verifyVpnSnapshot };
