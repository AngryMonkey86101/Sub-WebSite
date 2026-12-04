import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';

const digest = (data) => createHash('sha256').update(data).digest('hex');

function backupSigner(value) {
  if (!value) return null;
  try {
    const data = Buffer.from(value, 'base64');
    if (data.toString('base64') !== value) throw new Error();
    const key = createPrivateKey({ key: data, format: 'der', type: 'pkcs8' });
    if (key.asymmetricKeyType !== 'ed25519' || !key.export({ format: 'der', type: 'pkcs8' }).equals(data)) throw new Error();
    return key;
  } catch {
    throw new Error('BACKUP_SIGNING_KEY: нужен закрытый ключ Ed25519 в формате PKCS#8 DER, записанный как base64');
  }
}

function signedFiles(files, { key, kind, portalHost, at, bundle = null }) {
  if (!key) return files;
  if (bundle !== null && !/^[0-9a-f]{32}$/.test(bundle)) throw new Error('неверный идентификатор комплекта бэкапа');
  const manifest = Buffer.from(`${JSON.stringify({
    version: 1,
    kind,
    portalHost,
    createdAt: new Date(at).toISOString(),
    bundle,
    files: Object.fromEntries(files.map(({ name, data }) => [name, digest(data)]))
  })}\n`);
  return [...files, { name: 'manifest.json', data: manifest }, { name: 'manifest.sig', data: sign(null, manifest, key) }];
}

function signingPublicKey(key) {
  return createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');
}

export { backupSigner, signedFiles, signingPublicKey };
