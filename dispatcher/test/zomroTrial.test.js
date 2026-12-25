import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createOrders } from '../src/orders.js';

// Этот код выполняется в дочернем Node перед блоком проверки из Bash.
// Подменены и API, и TCP, и sshpass. Настройки рабочего диспетчера не читаются.
async function mockZomro() {
  const { default: net } = await import('node:net');
  const { default: cp } = await import('node:child_process');
  const { PassThrough } = await import('node:stream');
  const { syncBuiltinESMExports } = await import('node:module');
  net.createConnection = ({ host }) => {
    console.log('mock TCP', host);
    const socket = new PassThrough();
    socket.setTimeout = () => {};
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  };
  cp.spawn = (cmd) => {
    console.log('mock spawn', cmd);
    const proc = new PassThrough();
    Object.assign(proc, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    queueMicrotask(() => { proc.stdout.write('Linux\nUbuntu 24.04 LTS\n'); proc.emit('close', 0); });
    return proc;
  };
  syncBuiltinESMExports();

  const active = { id: '7000001', servername: 'family-vpn-active', instance_status: 'active', ip: '192.0.2.1',
    datacenter: '17', pricelist_id: '7864', instances_os: 'ubuntu-24', os_distro: 'Ubuntu', os_version: '24.04 x64' };
  const servers = [active, { ...active, id: '7000002', servername: 'family-vpn-cancelled',
    pricelist_id: '7920', instance_status: 'building', ip: '' }];
  const reply = (doc) => Response.json({ doc });
  let forms = 0;
  globalThis.fetch = async (url, { body }) => {
    switch (body.get('func')) {
      case 'subaccount': return reply({ elem: { balance: '5.9000 EUR' } });
      case 'instances': return reply({ elem: servers });
      case 'v2.instances.order.param': {
        if (body.has('sok')) throw Error('Оплата v2 запрещена');
        const key = forms === 2 && process.env.LAST_IMAGE || 'fresh-ubuntu';
        return reply({ slist: { name: 'instances_os', val: { key, depend: 'pub', value: 'Ubuntu 24.04' } } });
      }
      case 'instances.order.param':
        if (!body.has('sok') && !body.has('sv_field')) forms++;
        if (!body.has('sok')) return reply({ slist: [
          { name: 'addon_7926', val: [{ key: '320', value: 'IPv6' }, { key: '321', value: 'IPv4' }] },
          { name: 'autoprolong', val: [{ key: '-50', value: process.env.NEW_PRICE || (forms === 2 && process.env.LAST_PRICE) || '0.3051 EUR за день' }] }
        ] });
        console.log('mock order', body.get('pricelist'), body.get('addon_7926'));
        servers.push({ ...active, id: '8000001', servername: body.get('servername'), pricelist_id: body.get('pricelist'), ip: '192.0.2.2', cost: '0.31 EUR / День' });
        return reply({ ok: 'ok' });
      case 'instances.delete':
        console.log('mock delete', body.get('elid'));
        if (process.env.STILL_VISIBLE) servers.at(-1).instance_status = 'deleting';
        else if (body.get('elid') === '8000001') servers.pop();
        return reply({ ok: 'ok' });
      default: throw new Error('Неожиданный запрос API');
    }
  };
}

function trial(t) {
  const dir = mkdtempSync(join(tmpdir(), 'zomro-trial-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const orders = createOrders(dir);
  orders.enqueue({ provider: 'zomro', id: '7000002', name: 'family-vpn-cancelled' });
  const script = readFileSync(new URL('../scripts/test-zomro-branch.sh', import.meta.url), 'utf8');
  const block = script.split("<<'NODE'\n")[1].split('\nNODE')[0];
  const invoke = (mode, offer, env) => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-', mode, offer], {
      cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 8000, input: 'await (' + mockZomro + ')();\n' + block,
      env: { DATA_DIR: dir, PORTAL_HOST: 'test.duckdns.org', ZOMRO_USER: 'demo', ZOMRO_PASSWORD: 'mockSecret',
        ZOMRO_PRICELIST: '7920', ZOMRO_DATACENTER: '17', ZOMRO_OS: 'ubuntu-24', ...env }
    });
    assert.ifError(r.error);
    const output = r.stdout + r.stderr;
    assert.doesNotMatch(output, /mockSecret/);
    assert.deepEqual(orders.queue().map((e) => e.id), ['7000002']);
    return { code: r.status, output, calls: output.match(/mock .+/g) ?? [] };
  };
  const r = invoke('check', '');
  assert.equal(r.code, 0, r.output);
  assert.match(r.output, /7000002/);
  assert.deepEqual(r.calls, []);
  const offer = r.output.match(/^OFFER=(.+)$/m)?.[1];
  assert.ok(offer, r.output);
  return { dir, run: (env) => invoke('run', offer, env), inspect: () => invoke('inspect', '') };
}

test('проба Zomro: --check показывает актуальный UUID при незавершённом тесте без покупки', (t) => {
  const { dir, inspect } = trial(t);
  createOrders(dir).track('family-vpn-test-old', { provider: 'zomro', until: Date.now() + 60000 });
  const r = inspect();
  assert.equal(r.code, 0, r.output);
  assert.match(r.output, /instances_os=fresh-ubuntu \(v2\)/);
  assert.doesNotMatch(r.output, /OFFER=/);
  assert.deepEqual(r.calls, []);
});

test('проба Zomro: образ обновился перед самой оплатой — новое подтверждение обязательно', (t) => {
  const r = trial(t).run({ LAST_IMAGE: 'next-ubuntu' });
  assert.notEqual(r.code, 0);
  assert.match(r.output, /последней форме/);
  assert.deepEqual(r.calls, []);
});

test('проба Zomro: при активном переезде оплата заблокирована', (t) => {
  const { dir, run } = trial(t);
  writeFileSync(join(dir, 'migration.lock'), '{}');
  const r = run();
  assert.notEqual(r.code, 0);
  assert.deepEqual(r.calls, []);
});

test('проба Zomro: ещё один неподтверждённый заказ блокирует покупку', (t) => {
  const { dir, run } = trial(t);
  createOrders(dir).reserve('family-vpn-pending', { provider: 'zomro', until: Date.now() + 60000 });
  const r = run();
  assert.notEqual(r.code, 0);
  assert.match(r.output, /незавершённый заказ/);
  assert.deepEqual(r.calls, []);
});

test('проба Zomro: изменение цены после подтверждения блокирует оплату', (t) => {
  const r = trial(t).run({ NEW_PRICE: '0.45 EUR за день' });
  assert.notEqual(r.code, 0);
  assert.deepEqual(r.calls, []);
});

test('проба Zomro: последняя форма перед оплатой стала дороже', (t) => {
  const r = trial(t).run({ LAST_PRICE: '0.99 EUR за день' });
  assert.notEqual(r.code, 0);
  assert.match(r.output, /последней форме/);
  assert.deepEqual(r.calls, []);
});

test('проба Zomro: один заказ, вход по SSH и удаление только нового VPS', (t) => {
  const { dir, run } = trial(t);
  const r = run();
  assert.equal(r.code, 0, r.output);
  assert.deepEqual(r.calls, ['mock order 7920 321', 'mock TCP 192.0.2.2', 'mock spawn sshpass', 'mock delete 8000001']);
  const log = readFileSync(join(dir, 'zomro-test-986c13f.log'), 'utf8');
  assert.match(log, /family-vpn-test-.*[\s\S]+8000001[\s\S]+ИТОГ=0\s*$/);
  assert.doesNotMatch(log, /mockSecret|authinfo|SSHPASS/);
  const repeat = run();
  assert.notEqual(repeat.code, 0);
  assert.deepEqual(repeat.calls, []);
});

test('проба Zomro: удаление не подтверждено, пока новый VPS остаётся в списке', (t) => {
  const r = trial(t).run({ STILL_VISIBLE: '1' });
  assert.notEqual(r.code, 0, r.output);
  assert.equal(r.calls.at(-1), 'mock delete 8000001');
});
