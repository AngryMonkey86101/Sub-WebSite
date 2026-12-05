import { createHash, createPublicKey, verify } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

const PORTAL_FILES = ['env', 'amnezia.json', 'portal.sqlite', 'README.txt'];
const SIGNATURE_FILES = ['manifest.json', 'manifest.sig'];
const MAX_ARCHIVE = 256 * 1024 * 1024;

function ed25519(text) {
  const der = Buffer.from(text, 'base64');
  const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
  const encoded = key.export({ format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ed25519' || encoded.toString('base64') !== text) throw new Error('нужен ключ Ed25519 в формате DER base64');
  return key;
}

// Плоский ustar из портала. У каждого файла одно имя и один обычный заголовок.
function flatFiles(tar, allowed) {
  const result = new Map();
  let offset = 0;
  for (; offset + 512 <= tar.length; ) {
    const head = tar.subarray(offset, offset + 512);
    if (head.every((value) => value === 0)) break;
    const name = head.subarray(0, 100).toString().split('\0', 1)[0];
    const field = head.subarray(124, 136).toString().replace(/\0.*$/s, '').trim();
    const size = /^[0-7]+$/.test(field) ? Number.parseInt(field, 8) : NaN;
    const padded = Math.ceil(size / 512) * 512;
    if (!allowed.includes(name) || result.has(name) || ![0, 48].includes(head[156]) ||
        !head.subarray(345, 500).every((value) => value === 0) ||
        !Number.isSafeInteger(size) || offset + 512 + padded > tar.length) {
      throw new Error('в архиве есть неожиданный файл, повтор имени или небезопасная запись');
    }
    const checksum = Number.parseInt(head.subarray(148, 156).toString(), 8);
    let expected = 0;
    for (let i = 0; i < 512; i++) expected += i >= 148 && i < 156 ? 32 : head[i];
    if (checksum !== expected) throw new Error('заголовок файла в бэкапе повреждён');
    result.set(name, tar.subarray(offset + 512, offset + 512 + size));
    offset += 512 + padded;
  }
  if (tar.length - offset < 1024 || !tar.subarray(offset).every((value) => value === 0)) throw new Error('некорректный конец архива');
  return result;
}

function verifyBackupPayload(plain, { publicKey, portalHost, kind = 'portal', at = Date.now() }) {
  const allowed = kind === 'portal' ? PORTAL_FILES : ['caddy.tar.gz'];
  const files = flatFiles(gunzipSync(plain, { maxOutputLength: MAX_ARCHIVE }), [...allowed, ...SIGNATURE_FILES]);
  const required = allowed.filter((name) => name !== 'README.txt');
  const missing = required.filter((name) => !files.has(name));
  if (missing.length) throw new Error(`в бэкапе нет ${missing.join(', ')}`);
  const manifest = files.get('manifest.json');
  const signature = files.get('manifest.sig');
  const names = [...files.keys()];
  if (!manifest && !signature) {
    return { names, createdAt: null, bundle: null };
  }
  if (!publicKey) throw new Error('впишите доверенный BACKUP_SIGNING_PUBLIC_KEY на диспетчере');
  if (!manifest || manifest.length > 16384 || signature?.length !== 64 || !verify(null, manifest, ed25519(publicKey), signature)) {
    throw new Error('подпись манифеста не прошла проверку');
  }
  const data = JSON.parse(manifest);
  const createdAt = Date.parse(data?.createdAt);
  if (data?.version !== 1 || data.kind !== kind || data.portalHost !== portalHost ||
      !Number.isFinite(createdAt) || new Date(createdAt).toISOString() !== data.createdAt || createdAt > at + 300000 ||
      (data.bundle !== null && !/^[0-9a-f]{32}$/.test(data.bundle ?? ''))) {
    throw new Error('в манифесте неправильное имя портала, время или тип архива');
  }
  const payload = names.filter((name) => !SIGNATURE_FILES.includes(name));
  if (!data.files || Object.keys(data.files).length !== payload.length ||
      payload.some((name) => createHash('sha256').update(files.get(name)).digest('hex') !== data.files[name])) {
    throw new Error('состав или контрольные суммы архива не совпадают с манифестом');
  }
  return { names, createdAt, bundle: data.bundle };
}

export { verifyBackupPayload };
