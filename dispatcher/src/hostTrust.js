import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { join } from 'node:path';
import { createState, withStateLock } from './state.js';

function parseHostKey(line) {
  const match = /^ssh-ed25519 ([A-Za-z0-9+/]{68})(?:[ \t][^\r\n]*)?$/.exec(String(line ?? '').trim());
  if (!match) throw new Error('Нужен открытый ключ ssh-ed25519 из консоли самого VPS');
  const key = Buffer.from(match[1], 'base64');
  if (key.readUInt32BE(0) !== 11 || key.subarray(4, 15).toString() !== 'ssh-ed25519' || key.readUInt32BE(15) !== 32) {
    throw new Error('Некорректный открытый ключ SSH');
  }
  return {
    publicKey: `ssh-ed25519 ${match[1]}`,
    fingerprint: `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=$/, '')}`
  };
}

function sameHost(left, right) {
  return Boolean(left && left.provider === right.provider && left.id === String(right.id) && left.name === right.name && left.ip === right.ip);
}

function sshHostOptions(file) {
  const quoted = '"' + file.replace(/["\\]/g, '\\$&') + '"';
  return [
    '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${quoted}`,
    '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'UpdateHostKeys=no', '-o', 'HostKeyAlgorithms=ssh-ed25519'
  ];
}

function createHostTrust(dataDir, { now = Date.now } = {}) {
  const state = createState(dataDir, 'ssh-trust.json');
  const directory = join(dataDir, 'host-keys');
  const keyOf = (provider, id) => {
    if (!['zomro', 'aeza'].includes(provider) || !/^\d{1,12}$/.test(String(id))) throw new Error('Нужны хостер и номер VPS');
    return `${provider}-${id}`;
  };
  const fileFor = (key) => join(directory, key);

  function request(server, expiresAt) {
    if (!isIPv4(server.ip)) throw new Error('Для проверки ключа VPS нужен IPv4');
    const key = keyOf(server.provider, server.id);
    state.update(key, (current) => sameHost(current?.server, server) ? { ...current, expiresAt } : {
      server: { provider: server.provider, id: String(server.id), name: server.name, ip: server.ip }, expiresAt
    });
  }

  function approve(provider, id, publicKey) {
    const parsed = parseHostKey(publicKey);
    const key = keyOf(provider, id);
    return withStateLock(dataDir, () => {
      const current = state.get(key);
      if (!current || now() >= current.expiresAt) throw new Error('Этот VPS сейчас не ожидает подтверждения ключа SSH');
      if (current.publicKey && current.publicKey !== parsed.publicKey) throw new Error('Для этого VPS уже подтверждён другой ключ SSH');
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const file = fileFor(key);
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, `${current.server.ip} ${parsed.publicKey}\n`, { mode: 0o600 });
      renameSync(temp, file);
      state.set(key, { ...current, ...parsed });
      return { server: current.server, fingerprint: parsed.fingerprint };
    });
  }

  function verified(server) {
    const key = keyOf(server.provider, server.id);
    const current = state.get(key);
    if (!current?.publicKey || !sameHost(current.server, server)) return null;
    return { file: fileFor(key), publicKey: current.publicKey };
  }

  function closeRequest(server) {
    const key = keyOf(server.provider, server.id);
    state.update(key, (entry) => sameHost(entry?.server, server) ? { ...entry, expiresAt: now() } : entry);
  }

  function instruction(server) {
    return `В консоли хостера для VPS ${server.id} (${server.ip}) выполните cat /etc/ssh/ssh_host_ed25519_key.pub. Затем на диспетчере: node src/cli.js ssh-approve ${server.provider} ${server.id} "ssh-ed25519 …".`;
  }

  return { request, approve, verified, closeRequest, instruction };
}

export { createHostTrust, parseHostKey, sameHost, sshHostOptions };
