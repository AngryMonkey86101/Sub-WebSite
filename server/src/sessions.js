import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { LIMITS } from './config.js';
import { newToken, sha256 } from './crypto.js';
import { transaction } from './db.js';

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const SHORT_CODE = /^\d{8}$/;

function createSessions({ db, config, now }) {
  const q = {
    link: db.prepare(`SELECT a.token_hash, a.expires_at, a.shortcut_hash, m.id, m.role
      FROM access_tokens a JOIN members m ON m.id = a.member_id
      WHERE a.via IS NULL AND a.expires_at > ? AND (a.token_hash = ? OR a.shortcut_hash = ?)`),
    linkByHash: db.prepare('SELECT * FROM access_tokens WHERE token_hash = ? AND expires_at > ?'),
    attachShortcut: db.prepare('UPDATE access_tokens SET shortcut_hash = ? WHERE token_hash = ? AND shortcut_hash IS NULL'),
    addLink: db.prepare('INSERT INTO access_tokens (token_hash, member_id, created_at, expires_at, shortcut_hash) VALUES (?, ?, ?, ?, ?)'),
    add: db.prepare('INSERT INTO sessions (token_hash, member_id, link_hash, via, created_at, expires_at, admin_confirmed_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    get: db.prepare(`SELECT m.*, s.token_hash AS sessionHash, s.link_hash AS sessionLinkHash, s.via AS sessionVia,
        s.expires_at AS sessionExpiresAt, s.admin_confirmed_at AS adminConfirmedAt
      FROM sessions s JOIN members m ON s.member_id = m.id
      WHERE s.token_hash = ? AND s.expires_at > ?`),
    revoke: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
    revokeVia: db.prepare('DELETE FROM sessions WHERE member_id = ? AND via = ?'),
    revokeAll: db.prepare('DELETE FROM sessions WHERE member_id = ?'),
    hasAccess: db.prepare(`SELECT
      EXISTS (SELECT 1 FROM access_tokens WHERE member_id = @member AND via IS NULL AND expires_at > @at)
      OR EXISTS (SELECT 1 FROM sessions WHERE member_id = @member AND expires_at > @at) AS active`),
    removeLinks: db.prepare('DELETE FROM access_tokens WHERE member_id = ?'),
    sweep: db.prepare('DELETE FROM sessions WHERE expires_at <= ?'),
    sweepLinks: db.prepare('DELETE FROM access_tokens WHERE expires_at <= ?'),
    addCode: db.prepare(`INSERT INTO admin_confirmations (scope, member_id, code_hash, expires_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(scope) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0`),
    code: db.prepare('SELECT * FROM admin_confirmations WHERE scope = ? AND member_id = ? AND expires_at > ? AND attempts < ?'),
    countFailedCode: db.prepare('UPDATE admin_confirmations SET attempts = attempts + 1 WHERE scope = ?'),
    removeCode: db.prepare('DELETE FROM admin_confirmations WHERE scope = ?'),
    removeSentCode: db.prepare('DELETE FROM admin_confirmations WHERE scope = ? AND code_hash = ?'),
    removeCodes: db.prepare('DELETE FROM admin_confirmations WHERE member_id = ?'),
    sweepCodes: db.prepare('DELETE FROM admin_confirmations WHERE expires_at <= ?')
  };

  const mac = (text) => createHmac('sha256', config.keyEncryptionKey).update(text).digest('base64url');
  const shortcutToken = (linkHash) => mac(`shortcut:${linkHash}`);
  const codeHash = (scope, code) => mac(`admin-confirmation:${scope}:${code}`);
  const lookupLink = (token) => {
    if (typeof token !== 'string' || !TOKEN.test(token)) return null;
    const hash = sha256(token);
    return q.link.get(now(), hash, hash) ?? null;
  };

  function find(token) {
    if (typeof token !== 'string' || !TOKEN.test(token)) return null;
    const at = now();
    const member = q.get.get(sha256(token), at);
    if (!member) return null;
    return { ...member, adminFresh: member.adminConfirmedAt !== null &&
      member.adminConfirmedAt <= at && at - member.adminConfirmedAt < LIMITS.adminFreshTtl };
  }

  function create(member, { via = 'browser', linkHash = null, adminConfirmedAt = null, expiresAt = Infinity } = {}) {
    const at = now();
    const ttl = via === 'tg' ? LIMITS.telegramSessionTtl : member.role === 'admin' ? LIMITS.adminSessionTtl : LIMITS.browserSessionTtl;
    const accessToken = newToken();
    const expiry = Math.min(at + ttl, expiresAt);
    q.add.run(sha256(accessToken), member.id, linkHash, via, at, expiry, adminConfirmedAt);
    return { accessToken, maxAge: Math.floor((expiry - at) / 1000) };
  }

  function createLink(member) {
    const linkToken = newToken();
    const linkHash = sha256(linkToken);
    const at = now();
    const expiresAt = at + (member.role === 'admin' ? LIMITS.adminLinkTtl : LIMITS.personalLinkTtl);
    q.addLink.run(linkHash, member.id, at, expiresAt, member.role === 'admin' ? null : sha256(shortcutToken(linkHash)));
    return { linkToken, linkHash, expiresAt };
  }

  function browserLogin(token) {
    return transaction(db, () => {
      const link = lookupLink(token);
      if (!link) return null;
      if (link.role !== 'admin' && !link.shortcut_hash) {
        q.attachShortcut.run(sha256(shortcutToken(link.token_hash)), link.token_hash);
      }
      return {
        ...create(link, { linkHash: link.token_hash, expiresAt: link.expires_at }),
        needsConfirmation: link.role === 'admin'
      };
    });
  }

  function shortcut(member) {
    if (member?.role === 'admin' || !member?.sessionLinkHash) return null;
    return q.linkByHash.get(member.sessionLinkHash, now()) ? shortcutToken(member.sessionLinkHash) : null;
  }

  function revoke(token) {
    if (typeof token !== 'string' || !TOKEN.test(token)) return;
    const hash = sha256(token);
    q.revoke.run(hash);
    q.removeCode.run(hash);
  }

  function clear(memberId) {
    q.revokeAll.run(memberId);
    q.removeLinks.run(memberId);
    q.removeCodes.run(memberId);
  }

  function issueCode(token) {
    const member = find(token);
    if (member?.role !== 'admin') return null;
    const scope = member.sessionHash;
    const value = String(randomInt(0, 100000000)).padStart(8, '0');
    const hash = codeHash(scope, value);
    q.addCode.run(scope, member.id, hash, now() + LIMITS.adminCodeTtl);
    return { value, cancel: () => q.removeSentCode.run(scope, hash) };
  }

  function issueRecoveryCode(member) {
    if (member?.role !== 'admin') return null;
    const scope = `cli:${member.id}`;
    const value = newToken();
    q.addCode.run(scope, member.id, codeHash(scope, value), now() + LIMITS.adminCodeTtl);
    return value;
  }

  function confirm(token, value) {
    return transaction(db, () => {
      const member = find(token);
      if (member?.role !== 'admin' || typeof value !== 'string') return null;
      const scope = SHORT_CODE.test(value) ? member.sessionHash : TOKEN.test(value) ? `cli:${member.id}` : null;
      if (!scope) return null;
      const stored = q.code.get(scope, member.id, now(), LIMITS.adminCodeAttempts);
      if (!stored) return null;
      const hash = codeHash(scope, value);
      if (!timingSafeEqual(Buffer.from(hash), Buffer.from(stored.code_hash))) {
        q.countFailedCode.run(scope);
        return null;
      }
      q.removeCode.run(scope);
      revoke(token);
      return create(member, { linkHash: member.sessionLinkHash, expiresAt: member.sessionExpiresAt, adminConfirmedAt: now() });
    });
  }

  function sweep() {
    const at = now();
    q.sweep.run(at);
    q.sweepLinks.run(at);
    q.sweepCodes.run(at);
  }

  return {
    create, createLink, browserLogin, shortcut, find, revoke, clear, sweep, issueCode, issueRecoveryCode, confirm,
    revokeTelegram: (id) => q.revokeVia.run(id, 'tg'),
    hasAccess: (id) => Boolean(q.hasAccess.get({ member: id, at: now() }).active),
    shortcutLinkExists: (token) => {
      const link = lookupLink(token);
      return Boolean(link && link.role !== 'admin');
    }
  };
}

export { createSessions };
