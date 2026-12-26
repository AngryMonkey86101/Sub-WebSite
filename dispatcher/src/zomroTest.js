import { createConnection } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { notReady, ZomroBuildTimeout } from './cloud.js';
import { stopper, CancelledError } from './cancel.js';

// Пробный заказ у Zomro (команда zomro-test, этап 4): заказать сервер, дождаться IP, войти по
// паролю root, удалить. Проверяет на живом аккаунте то, что без денег не проверить: подтверждение
// заказа, оплату с баланса, получение IP, вход и удаление. Стоит несколько центов — оплата почасовая.
// Если после заказа что-то пошло не так, сервер всё равно удаляется; не удалился — громкое сообщение.

function tcpOpen(host, port, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

// orders — учёт заказов (orders.js): если тест прервётся, служба удалит брошенный сервер сама
async function zomroTest({ cloud, run, notify, orders = null, protects, cancel = null, out = console.log, now = () => Date.now(), wait = sleep, tcp = tcpOpen, buildTimeoutMs = 90 * 60000, sshTimeoutMs = 20 * 60000 }) {
  const started = now();
  const minutes = () => `${Math.max(1, Math.round((now() - started) / 60000))} мин`;
  const { amount, currency } = await cloud.balance();
  out(`Баланс: ${amount} ${currency}`);
  if (amount < 0.5) throw new Error(`На балансе ${amount} ${currency} — пополните хотя бы до 1 EUR`);

  // до этого срока заказ ждёт сам тест; потом, если сервер так и остался, его удалит служба
  const tracking = { until: now() + buildTimeoutMs + sshTimeoutMs + 15 * 60000, provider: cloud.provider ?? 'zomro', purchasedAt: now() };
  let submitted = null;
  let ordered;
  try {
    ordered = await cloud.order({}, (name, terms) => {
      tracking.purchasedAt = now();
      tracking.price = terms?.price;
      orders?.reserve(name, { ...tracking, ...terms });
      submitted = name;
    });
  } catch (err) {
    if (submitted && err.rejected) orders?.done(submitted);
    throw err;
  }
  if (!submitted) orders?.track(ordered.name, tracking);
  if (ordered.warning) out(`⚠️ ${ordered.name}: ${ordered.warning}. Проверяю список VPS без повторного заказа.`);
  else out(`✓ Заказ отправлен: ${ordered.name}. Жду сборку до ${Math.round(buildTimeoutMs / 60000)} мин`);
  let server = null;
  try {
    server = await cloud.waitFor(ordered.name, {
      timeoutMs: buildTimeoutMs,
      buildLimitMs: orders && cloud.provider === 'zomro' ? buildTimeoutMs : undefined,
      shouldStop: stopper(cancel, now()),
      expected: ordered.expected,
      onFound: (s) => {
        server = s;
        orders?.found(s, tracking);
      },
      progress: ({ minutes: m, status }) => out(`  … собирается ${m} мин, состояние: ${status}`)
    });
    out(`✓ Сервер активен: id ${server.id}, IP ${server.ip} — через ${minutes()}`);

    // SSH открывается не сразу: облако ещё ставит систему
    const deadline = now() + sshTimeoutMs;
    while (!(await tcp(server.ip, 22))) {
      if (now() >= deadline) throw new Error(`порт SSH ${server.ip}:22 не открылся за ${Math.round(sshTimeoutMs / 60000)} мин`);
      await wait(10000);
    }
    out(`✓ Порт SSH открыт — через ${minutes()}`);

    // вход по паролю root, заданному при заказе; пароль — через переменную окружения, не в аргументах
    const res = await run('sshpass', ['-e', 'ssh', '-F', '/dev/null', '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'ConnectTimeout=20', '-o', 'PubkeyAuthentication=no', `root@${server.ip}`, 'uname -sr && . /etc/os-release && echo "$PRETTY_NAME"'], {
      env: { ...process.env, SSHPASS: ordered.password },
      timeoutMs: 60000
    });
    if (res.code !== 0) throw new Error(`вход root по паролю не удался: ${res.missing ? 'нет sshpass — пересоберите образ' : res.stderr.trim().split('\n').at(-1) || `код ${res.code}`}`);
    out(`✓ Вход root по паролю: ${res.stdout.toString().trim().replace(/\n/g, ', ')}`);
  } catch (err) {
    // причину — сразу в вывод: дальше её не заслонит ошибка удаления
    out(`✗ ${err.message} (через ${minutes()} после заказа)`);
    if (err instanceof ZomroBuildTimeout && orders) {
      // Пока идёт сборка, Zomro запрещает удаление. Дальше за VPS следит служба.
      ordered.abandoned = true;
      const target = err.server;
      if (target.name !== ordered.name || target.id !== server?.id ||
          !orders.queueStalledTest(target, { protects, finished: true })) {
        throw new Error(`Не удалось безопасно перенести ${ordered.name} в очередь. Проверьте servers.`);
      }
      err.queuedTest = { name: target.name, id: target.id };
      const message = `Пробный VPS ${target.name} (id ${target.id}) в очереди на удаление. До удаления возможны списания.`;
      out(message);
      await notify(`⚠️ ${message}`);
    }
    if (err.unconfirmed) {
      ordered.abandoned = true;
      if (server) out(`⚠️ Состояние ${ordered.name} не подтверждено. Запись сохранена для проверки.`);
      else out(orders
        ? `⚠️ Сервер ${ordered.name} так и не появился в списке. Если Zomro соберёт его позже, диспетчер удалит его сам (проверяет раз в 10 минут)`
        : `⚠️ Проверьте заказ ${ordered.name} в кабинете Zomro`);
    }
    // отменили ожидание: собирающийся сервер — в очередь на удаление, ждать его здесь не нужно
    if (err instanceof CancelledError && orders) {
      ordered.abandoned = true;
      const r = await orders.abandon({ cloud, provider: cloud.provider ?? 'zomro', name: ordered.name });
      out(r.queued ? `  ${ordered.name} (id ${r.id}) — в очереди на удаление: служба удалит его после сборки` : `  ${ordered.name} ещё не виден у хостера — уборка удалит его, когда появится`);
    }
    throw err;
  } finally {
    // удалить в любом случае: и после успеха, и после ошибки. Пока сервер собирается, Zomro
    // удалять его не даёт — тогда ждать конца сборки и удалить
    const target = ordered.abandoned ? null : server ?? (await cloud.servers()).find((s) => s.name === ordered.name);
    if (target) {
      try {
        if (protects?.(tracking.provider, target)) throw new Error('VPS защищён от удаления');
        await cloud.removeWhenReady(target.id, {
          expectedName: ordered.name, guard: v => !protects?.(tracking.provider, v),
          timeoutMs: buildTimeoutMs,
          progress: () => out(`  … Zomro не даёт удалить сервер ${target.id}, пока он собирается — жду конца сборки (до ${Math.round(buildTimeoutMs / 60000)} мин)`)
        });
        if (orders && (await cloud.servers()).some(s => s.id === target.id)) {
          orders.enqueue({ provider: tracking.provider, id: target.id, name: ordered.name, paidUntil: target.paidUntil, deleteRequestedAt: now() });
        }
        orders?.done(ordered.name);
        out(`✓ Удаление сервера ${target.id} отправлено — через ${minutes()} после заказа`);
      } catch (err) {
        out(`✗ Сервер ${target.id} не удалился: ${err.message}`);
        const later = orders && notReady(err);
        await notify(later
          ? `⚠️ Пробный сервер ${ordered.name} (id ${target.id}) всё ещё собирается, Zomro не даёт его удалить. Диспетчер удалит его сам, как только сборка закончится (проверяет раз в 10 минут).`
          : `⚠️ Пробный сервер ${ordered.name} (id ${target.id}) не удалился: ${err.message}. Удалите его в кабинете Zomro — он стоит денег.`);
        throw err;
      }
    } else if (!ordered.abandoned) {
      out(orders
        ? `⚠️ Сервер ${ordered.name} так и не появился в списке. Если Zomro соберёт его позже, диспетчер удалит его сам (проверяет раз в 10 минут)`
        : `⚠️ Сервер ${ordered.name} не найден в списке — проверьте кабинет Zomro: если он есть, удалите вручную`);
    }
  }
  // удалился ли на самом деле
  for (let i = 0; i < 20; i++) {
    const still = (await cloud.servers()).find((s) => s.name === ordered.name || (server?.id && s.id === server.id));
    if (!still) {
      if (server?.id) orders?.dequeue(tracking.provider, server.id);
      out(`✓ Сервер удалён — всё заняло ${minutes()}`);
      return { ok: true, minutes: (now() - started) / 60000 };
    }
    if (/delet|удал/i.test(still.status ?? '')) {
      out(`Удаление VPS ${still.id} ещё не подтверждено хостером.`);
      return { ok: false };
    }
    await wait(15000);
  }
  out(`⚠️ Сервер ${ordered.name} всё ещё в списке через 5 минут после удаления — проверьте кабинет Zomro`);
  return { ok: false };
}

export { zomroTest, tcpOpen };
