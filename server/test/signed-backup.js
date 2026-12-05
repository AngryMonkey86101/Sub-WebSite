import { createHash, createPublicKey, sign } from 'node:crypto';

// Формат архивов, созданных версией с подписью.
function signedFiles(files, { key, kind, portalHost, at, bundle = null }) {
  const manifest = Buffer.from(`${JSON.stringify({
    version: 1,
    kind,
    portalHost,
    createdAt: new Date(at).toISOString(),
    bundle,
    files: Object.fromEntries(files.map(({ name, data }) => [name, createHash('sha256').update(data).digest('hex')]))
  })}\n`);
  return [...files, { name: 'manifest.json', data: manifest }, { name: 'manifest.sig', data: sign(null, manifest, key) }];
}

function signingPublicKey(key) {
  return createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');
}

export { signedFiles, signingPublicKey };
