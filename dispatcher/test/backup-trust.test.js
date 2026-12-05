import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { createTar } from '../../server/src/tar.js';
import { signedFiles, signingPublicKey } from '../../server/test/signed-backup.js';
import { verifyBackupPayload } from '../src/backupTrust.js';

const key = generateKeyPairSync('ed25519').privateKey;
const other = generateKeyPairSync('ed25519').privateKey;
const portalHost = 'proxyizi.duckdns.org';
const at = Date.UTC(2026, 10, 29, 10);
const files = [
  { name: 'env', data: `PORTAL_HOST=${portalHost}\n` },
  { name: 'amnezia.json', data: '{}' },
  { name: 'portal.sqlite', data: 'fixture' }
];
const zip = (entries) => gzipSync(createTar(entries));
const signed = signedFiles(files, { key, kind: 'portal', at, portalHost });
const options = { publicKey: signingPublicKey(key), portalHost, at };

test('подписанный бэкап проверяется доверенным ключом, датой и именем портала', () => {
  assert.equal(verifyBackupPayload(zip(signed), options).createdAt, at);
  assert.throws(() => verifyBackupPayload(zip(signed), { ...options, publicKey: signingPublicKey(other) }), /подпись/);
  assert.throws(() => verifyBackupPayload(zip(signed), { ...options, portalHost: 'other.duckdns.org' }), /имя портала/);
  assert.throws(() => verifyBackupPayload(zip(signed), { ...options, at: at - 3600000 }), /время/);
  assert.throws(() => verifyBackupPayload(zip(signed), { portalHost, at }), /BACKUP_SIGNING_PUBLIC_KEY/);
});

test('состав архива и контрольные суммы проверяются до передачи на сервер', () => {
  const altered = signed.map((file) => file.name === 'portal.sqlite' ? { ...file, data: 'changed' } : file);
  assert.throws(() => verifyBackupPayload(zip(altered), options), /контрольные суммы/);
  assert.throws(() => verifyBackupPayload(zip([...signed, files[0]]), options), /повтор имени/);
});

test('обычный бэкап проверяется без ключа подписи, опасный или неполный архив отклоняется', () => {
  assert.deepEqual(verifyBackupPayload(zip(files), { portalHost, at }), {
    names: files.map(({ name }) => name), createdAt: null, bundle: null
  });
  assert.equal(verifyBackupPayload(zip(files), options).createdAt, null);
  assert.throws(() => verifyBackupPayload(zip(files.slice(0, 2)), { portalHost, at }), /нет portal.sqlite/);
  assert.throws(() => verifyBackupPayload(zip([...files, { name: '../env', data: 'unexpected' }]), { portalHost, at }), /неожиданный файл/);
});
