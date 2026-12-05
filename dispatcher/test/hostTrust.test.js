import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHostTrust, parseHostKey } from '../src/hostTrust.js';

const candidate = { provider: 'zomro', id: '7399999', name: 'family-vpn-20261129-0800', ip: '192.0.2.25' };
const key = (value) => `ssh-ed25519 ${Buffer.concat([
  Buffer.from('0000000b7373682d6564323535313900000020', 'hex'), Buffer.alloc(32, value)
]).toString('base64')}`;

test('ключ SSH из консоли сохраняется только для заказанного VPS и его адреса', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatcher-ssh-trust-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let time = 1;
  const trust = createHostTrust(dir, { now: () => time });
  assert.throws(() => trust.approve(candidate.provider, candidate.id, key(7)), /не ожидает/);
  assert.throws(() => parseHostKey(`${key(7)}\n${key(8)}`), /открытый ключ/);
  trust.request(candidate, 100);
  assert.equal(trust.verified(candidate), null);
  const approval = trust.approve(candidate.provider, candidate.id, `${key(7)} user@new-host`);
  assert.match(approval.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
  const restarted = createHostTrust(dir, { now: () => time });
  assert.equal(readFileSync(restarted.verified(candidate).file, 'utf8'), `${candidate.ip} ${key(7)}\n`);
  assert.equal(restarted.verified({ ...candidate, ip: '192.0.2.26' }), null);
  assert.equal(restarted.verified({ ...candidate, provider: 'aeza' }), null);
  assert.throws(() => trust.approve(candidate.provider, candidate.id, key(8)), /другой ключ/);
  time = 100;
  assert.throws(() => trust.approve(candidate.provider, candidate.id, key(7)), /не ожидает/);
  assert.equal(trust.verified(candidate).publicKey, key(7));
});
