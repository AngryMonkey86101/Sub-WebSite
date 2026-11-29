import { transaction } from './db.js';
import { DAY } from './config.js';

function createSlotTerms({ db, termEnd, parsePeriodKey }) {
  const q = {
    untrackedSlots: db.prepare('SELECT s.*, m.code FROM slots s JOIN members m ON m.id = s.member_id WHERE NOT EXISTS (SELECT 1 FROM slot_terms t WHERE t.slot_id = s.id)'),
    legacyOrders: db.prepare("SELECT * FROM orders WHERE member_id = ? AND status = 'paid' AND kind = 'paid' AND paid_at IS NOT NULL AND term_slots_recorded = 0 ORDER BY paid_at, id"),
    legacyChanges: db.prepare("SELECT 1 FROM events WHERE member_code = ? AND at >= ? AND type IN ('gift', 'referral_cut') LIMIT 1"),
    renewalReferences: db.prepare('SELECT renew FROM orders WHERE renew IS NOT NULL'),
    lastSlot: db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM slots'),
    initSequence: db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('last_slot_id', ?)"),
    nextId: db.prepare("UPDATE settings SET value = MAX(CAST(value AS INTEGER), (SELECT COALESCE(MAX(id), 0) FROM slots)) + 1 WHERE key = 'last_slot_id' RETURNING CAST(value AS INTEGER) AS id"),
    sequence: db.prepare("SELECT 1 FROM settings WHERE key = 'last_slot_id'"),
    slotsOf: db.prepare('SELECT * FROM slots WHERE member_id = ?'),
    opaqueWithoutOrigin: db.prepare('SELECT s.id FROM slot_terms t JOIN slots s ON s.id = t.slot_id WHERE s.member_id = ? AND s.order_id IS NULL AND t.untracked = 1'),
    slotsByOrder: db.prepare('SELECT s.* FROM slot_terms t JOIN slots s ON s.id = t.slot_id WHERE t.order_id = ?'),
    terms: db.prepare('SELECT * FROM slot_terms WHERE slot_id = ? ORDER BY id'),
    add: db.prepare('INSERT INTO slot_terms (slot_id, order_id, starts_at, ends_at, granted_ms, untracked) VALUES (?, ?, ?, ?, ?, ?)'),
    update: db.prepare('UPDATE slot_terms SET starts_at = ?, ends_at = ? WHERE id = ?')
  };

  const renews = (order, slot) => (order.renew?.split(',').includes(String(slot.id)) ?? false) && slot.created_at <= order.paid_at;

  function record(slotId, orderId, start, end, untracked = false) {
    q.add.run(slotId, orderId, start, end, end - start, Number(untracked));
  }

  // История старого места годится для пересчёта, если известна первая покупка, а все
  // последующие продления дают ровно тот срок, который уже хранится в базе.
  function migrateSlot(slot, orders) {
    const first = orders.find((order) => order.id === slot.order_id);
    if (!first || first.paid_at > slot.created_at || q.legacyChanges.get(slot.code, slot.created_at)) return false;
    const relevant = [first, ...orders.filter((order) => order.id !== first.id && renews(order, slot))];
    const terms = [];
    let end = 0;
    for (const order of relevant) {
      const period = parsePeriodKey(order.period);
      if (!period || order.refunded >= order.amount) return false;
      const start = Math.max(end, order.paid_at);
      end = termEnd(end, period, order.paid_at);
      if (end <= start) return false;
      terms.push({ order, start, end });
    }
    if (end !== slot.until) return false;
    for (const { order, start, end: until } of terms) record(slot.id, order.id, start, until);
    return true;
  }

  transaction(db, () => {
    // Ссылки на удалённые места могут оставаться в заказах на продление.
    if (!q.sequence.get()) {
      let lastId = q.lastSlot.get().id;
      for (const { renew } of q.renewalReferences.all()) {
        for (const value of renew.split(',')) {
          const id = Number(value);
          if (Number.isSafeInteger(id) && id > lastId) lastId = id;
        }
      }
      q.initSequence.run(String(lastId));
    }
    const byMember = new Map();
    for (const slot of q.untrackedSlots.all()) {
      if (!byMember.has(slot.member_id)) byMember.set(slot.member_id, q.legacyOrders.all(slot.member_id));
      if (!migrateSlot(slot, byMember.get(slot.member_id))) record(slot.id, null, slot.until, slot.until, true);
    }
  });

  function planReduction(order, at, limit = Infinity) {
    const pairs = [];
    if (!order.member_id) return { pairs, reviewSlots: [], days: 0 };
    const known = q.slotsByOrder.all(order.id);
    const reviewSlots = new Set();
    let removedMs = 0;
    if (!order.term_slots_recorded) {
      const all = q.slotsOf.all(order.member_id);
      const associated = all.filter((slot) => slot.order_id === order.id || renews(order, slot)).map((slot) => slot.id);
      const knownIds = new Set(known.map((slot) => slot.id));
      for (const id of associated) if (!knownIds.has(id)) reviewSlots.add(id);
      // В старой базе заказ мог предшествовать появлению самих мест.
      if (!known.length && !associated.length && !order.renew) {
        for (const { id } of q.opaqueWithoutOrigin.all(order.member_id)) reviewSlots.add(id);
      }
    }
    for (const slot of known) {
      const terms = q.terms.all(slot.id);
      const index = terms.findIndex((term) => term.order_id === order.id);
      if (slot.member_id !== order.member_id || terms.at(-1).ends_at !== slot.until ||
          terms.some((term, position) => position > 0 && term.starts_at < terms[position - 1].ends_at)) {
        reviewSlots.add(slot.id);
        continue;
      }
      const target = terms[index];
      const removed = Math.min(limit, target.ends_at - Math.max(at, target.starts_at));
      if (removed <= 0) continue;
      removedMs = Math.max(removedMs, removed);
      const changes = [{ ...target, ends_at: target.ends_at - removed }];
      // Сдвигаем ещё не наступившие интервалы, сохраняя длительность каждого из них.
      for (const term of terms.slice(index + 1)) {
        changes.push({ ...term, starts_at: term.starts_at - removed, ends_at: term.ends_at - removed });
      }
      pairs.push({ slot, until: changes.at(-1).ends_at, changes });
    }
    return { pairs, reviewSlots: [...reviewSlots].sort((a, b) => a - b), days: Math.ceil(removedMs / DAY) };
  }

  function applyChanges(pairs) {
    for (const { changes } of pairs) {
      for (const { id, starts_at: start, ends_at: end } of changes) q.update.run(start, end, id);
    }
  }

  return { nextId: () => q.nextId.get().id, record, planReduction, applyChanges };
}

export { createSlotTerms };
