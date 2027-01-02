import { build } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';

for (const name of ['main', 'preload']) {
  await build({
    entryPoints: ['src/' + name + '.ts'], outfile: 'dist/' + name + '.cjs',
    bundle: true, platform: 'node', format: 'cjs', target: 'node22',
    external: ['electron', 'ssh2', 'electron-squirrel-startup', '../test/smoke.cjs']
  });
}
// Для ограниченной SSH-учётки можно установить ровно эти же команды на хосте.
for (const role of ['dispatcher', 'vpn']) {
  const script = await readFile('src/host.sh', 'utf8') + (role === 'dispatcher'
    ? '\n' + await readFile('src/dispatcher.sh', 'utf8') + '\n' + await readFile('src/snapshot.mjs', 'utf8') + '\nNOMAD_SNAPSHOT\n'
    : '\n');
  await writeFile('dist/' + role + '.sh', script.replaceAll('\r\n', '\n'));
}
