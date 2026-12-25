#!/usr/bin/env bash
# На VPS диспетчера: bash /root/test-zomro-branch.sh [--check | --status] [--tariff 7864]
# Один заказ на одно BUY. Новая попытка в этой версии только после передачи зависшего VPS в очередь.
set -euo pipefail
umask 077
repo=/root/sub-website
branch=codex/zomro-order-reliability
sha=1bc6f0cdd0d5c72902ac3865e61b68aaf1f1fe91
name=zomro-test-1bc6f0c
log=/data/$name.log
mode=ask
options=()
die() { printf '%s\n' "$*" >&2; exit 1; }
compose() { docker compose --ansi never "$@"; }
live() { compose exec -T dispatcher "$@"; }
while (( $# )); do
  case "$1" in
    --check|--status) [[ $mode == ask ]] || die 'Выберите один режим.'; mode=${1#--} ;;
    --tariff)
      [[ ${2-} =~ ^[0-9]{1,9}$ ]] || die 'Укажите номер тарифа после --tariff.'
      options=(-e "ZOMRO_PRICELIST=$2")
      shift ;;
    *) die 'Использование: bash test-zomro-branch.sh [--check | --status] [--tariff 7864]' ;;
  esac
  shift
done
[[ $EUID == 0 ]] || die 'Запустите скрипт от root на диспетчере.'
cd "$repo/dispatcher"
service=$(compose ps --status running -q dispatcher)
[[ -n $service ]] || die 'Рабочий диспетчер не запущен.'
show_status() {
  if [[ ${1-} != streamed ]]; then
    live sh -c 'if [ -f "$1" ]; then cat "$1"; else echo "Журнала пока нет."; fi' sh "$log"
  fi
  docker ps --filter "name=^/$name$" --format '{{.Names}} {{.Status}}'
  live node src/cli.js servers
  compose ps dispatcher
  git -C "$repo" log -1 --oneline
}
if [[ $mode == status ]]; then show_status; exit 0; fi
[[ $(docker inspect -f '{{.State.Health.Status}}' "$service") == healthy ]] || die 'Дождитесь состояния healthy рабочего диспетчера.'
if [[ $mode == ask ]]; then
  busy=$(docker ps --filter 'name=^/zomro-test-[0-9a-f]+$' --format '{{.Names}}')
  [[ -z $busy ]] || die "Предыдущая проба ещё выполняется ($busy). Дождитесь окончания и проверьте --status."
fi
if [[ $mode == ask ]] && live test -e "$log"; then
  last=$(live tail -n 1 "$log")
  if [[ ! $last =~ ИТОГ=1\ ОЧЕРЕДЬ=[0-9]+$ ]]; then
    echo 'Для этой версии уже есть журнал. Показываю результат без новой покупки.'
    show_status
    exit 0
  fi
fi

echo "Проверяю $branch, версия $sha"
git -C "$repo" fetch --no-tags --no-write-fetch-head origin "refs/heads/$branch:refs/remotes/origin/$branch"
git -C "$repo" merge-base --is-ancestor "$sha" "origin/$branch" || die 'В ветке нет проверенного коммита.'
git -C "$repo" diff --quiet "$sha" "origin/$branch" -- dispatcher/src dispatcher/package.json ||
  die 'Код ветки изменился после проверки. Заказ остановлен.'
work=$(mktemp -d /root/.zomro-test-1bc6f0c.XXXXXXXX)
cleanup() {
  # При разрыве SSH оставляем файлы работающему контейнеру.
  if [[ -n ${container-} ]] && docker inspect -f '{{.State.Running}}' "$container" 2>/dev/null | grep -qx true; then return; fi
  if [[ $work == /root/.zomro-test-1bc6f0c.???????? ]]; then rm -rf -- "$work"; fi
}
trap cleanup EXIT
mkdir "$work/app"
git -C "$repo" archive "$sha" dispatcher/src dispatcher/package.json |
  tar -x -C "$work/app" --strip-components=1

# Используем тот же zomroTest, что и CLI, с отдельным именем, журналом и контролем удаления.
cat > "$work/app/trial.mjs" <<'NODE'
import { randomUUID, createHash } from 'node:crypto';
import { existsSync, appendFileSync, writeFileSync, readFileSync, linkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from './src/config.js';
import { createState } from './src/state.js';
import { createPlannedRotation } from './src/plannedRotation.js';
import { createOrders, stalledServer } from './src/orders.js';
import { createCloud } from './src/cloud.js';
import { plain } from './src/zomro.js';
import { orderTerms } from './src/zomroForm.js';
import { zomroTest } from './src/zomroTest.js';
import { run } from './src/run.js';

const [, , mode, approved] = process.argv;
let logFile;
function out(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  console.log(line);
  if (logFile) {
    // Сбой записи после покупки не должен помешать удалению VPS.
    try { appendFileSync(logFile, line + '\n'); } catch { console.error('Ошибка записи журнала'); }
  }
}

async function trial() {
  const config = loadConfig();
  const { dataDir, zomro: settings } = config;
  if (settings?.url !== 'https://api.zomro.com/') throw Error('Проверьте настройки и адрес API Zomro.');
  const { pricelist, datacenter, buildTimeout, sshTimeout } = settings;
  const path = join(dataDir, 'zomro-test-1bc6f0c.log');
  const orders = createOrders(dataDir);
  const state = createState(dataDir);
  const plan = createPlannedRotation({ config, state, storage: createState(dataDir, 'planned-rotation.json'), orders,
    currentIp: () => state.get('monitor')?.ip });
  const protects = (provider, v) => plan.protects(provider, v) || state.get('rotation')?.server?.name === v.name;
  const previousQueuedId = () => {
    if (!existsSync(path)) return '';
    const last = readFileSync(path, 'utf8').trimEnd().split('\n').at(-1);
    const id = last.match(/^\[[^\]]+\] ИТОГ=1 ОЧЕРЕДЬ=(\d{1,12})$/)?.[1];
    if (!id) throw Error('Пробный заказ уже запускался. Проверьте --status.');
    return id;
  };
  // cloud.order ещё раз открывает форму. Сверяем именно последний ответ
  // перед sok=ok, не меняя код проверяемой ветки и не повторяя запрос.
  let latestTerms;
  const cloud = createCloud({ settings, trace: out, fetch: async (url, opts) => {
    const response = await fetch(url, opts);
    const body = opts.body;
    if (response.ok && body.get('func') === 'instances.order.param' && !body.has('sok') && !body.has('sv_field')) {
      latestTerms = null;
      try {
        const json = await response.clone().json();
        latestTerms = orderTerms(plain(json?.doc ?? json));
      } catch { /* ошибку формы обработает штатный клиент */ }
    }
    return response;
  } });
  function checkIdle() {
    if (existsSync(join(dataDir, 'migration.lock')) || plan.needsAttention() ||
        ['preparing', 'prepared', 'finishing'].includes(plan.status()?.phase)) {
      throw Error('Переезд уже идёт или требует проверки. Тест остановлен.');
    }
    const next = plan.timetable();
    if (next.enabled && config.autoProviders.length && next.orderAt <= Date.now() + 2 * buildTimeout + sshTimeout + 15 * 60000) {
      throw Error('Ожидание сборки и удаления может пересечься с плановой сменой.');
    }
  }
  function checkOrders(servers, report) {
    checkIdle();
    const skipped = new Set();
    const migration = state.get('migration');
    for (const e of orders.list()) {
      if (e.provider !== 'zomro' || !['pending', 'test', 'migration'].includes(e.purpose)) continue;
      const v = e.purpose !== 'pending' && Number.isFinite(e.until) && e.until <= Date.now() && stalledServer(e, servers);
      if (v && e.purpose === 'test' && orders.queueStalledTest(v, { protects })) {
        out(`Зависший пробный VPS ${e.name} (id ${v.id}) перенесён в очередь на удаление.`);
        continue;
      }
      // На старом диспетчере после неудачного переезда запись может не иметь ID.
      // Не изменяем её и не управляем удалением такого VPS из пробного скрипта.
      if (v && e.purpose === 'migration' && migration?.phase === 'failed' &&
          migration.provider === e.provider && migration.server === e.name &&
          (!migration.serverId || String(migration.serverId) === v.id) && !migration.ip && !protects(e.provider, v)) {
        skipped.add(v.id);
        if (report) out(`VPS ${e.name} (id ${v.id}) от неудачного переезда ещё собирается. Оставляю штатной уборке.`);
        continue;
      }
      throw Error(`Остался незавершённый заказ ${e.name}. Проверьте servers.`);
    }
    const queued = orders.queue().filter(e => e.provider === 'zomro');
    for (const v of servers) {
      if (queued.some(e => e.id === v.id && (!e.name || e.name === v.name))) {
        if (report) out(`VPS ${v.id} (${v.status}) уже в очереди на удаление. Тест его пропустит.`);
      } else if (!skipped.has(v.id) && v.ours && /build|creat|pending|activat|install|processing|provision/i.test(v.status)) {
        throw Error(`VPS ${v.id} ещё собирается и не стоит в очереди на удаление.`);
      }
    }
  }
  // --check только читает каталог, в том числе во время незавершённого старого теста.
  if (mode !== 'inspect') checkIdle();
  const { amount, currency } = await cloud.balance();
  out(`Баланс Zomro ${amount} ${currency}`);
  const before = await cloud.servers();
  out(`До заказа у Zomro серверов: ${before.length}, активных: ${before.filter(v => v.status === 'active').length}`);
  if (mode !== 'inspect') checkOrders(before, true);
  const queued = new Set(orders.queue().filter(e => e.provider === 'zomro').map(e => e.id));
  const form = await cloud.orderForm({ pricelist, datacenter, validate: true });
  const os = await cloud.pickOs({ pricelist, datacenter, form });
  const { ip, price, autoprolong } = form.terms;
  if (!price || Number(price) <= 0) throw Error('Суточная цена не распознана. Оплата остановлена.');
  out(`Тариф ${pricelist}, ДЦ ${datacenter}, ${price} EUR за день, autoprolong=${autoprolong}`);
  out(`IPv4 ${ip.field}=${ip.key}, ОС ${os.name}, instances_os=${os.id} (${form.source}), ожидание сборки до ${buildTimeout / 60000} мин, SSH до ${sshTimeout / 60000} мин`);
  if (mode === 'inspect') return;
  if (currency !== 'EUR' || amount < Math.max(0.5, Number(price))) throw Error('Проверьте валюту и баланс Zomro.');
  const retryId = previousQueuedId();
  if (retryId) out(`Прошлый тест передал VPS ${retryId} в очередь. Для новой покупки потребуется отдельное BUY.`);
  const fingerprint = terms => createHash('sha256').update(JSON.stringify([settings.user, pricelist, datacenter, os.id, terms, retryId])).digest('hex');
  const offer = fingerprint(form.terms);
  if (mode === 'check') { console.log('OFFER=' + offer); return; }
  if (mode !== 'run' || offer !== approved) throw Error('После подтверждения изменились условия заказа. Покупки не было.');

  const name = 'family-vpn-test-' + randomUUID().slice(0, 12);
  let id;
  const testCloud = {
    ...cloud,
    order: (_, reserve) => cloud.order({ name, os: os.id }, (wanted, terms, servers) => {
      checkOrders(servers, false);
      if (terms.os !== os.id || !latestTerms || fingerprint(latestTerms) !== approved) throw Error('Условия в последней форме изменились. Покупки не было.');
      if (retryId) {
        if (previousQueuedId() !== retryId) throw Error('Предыдущий заказ изменился. Покупки не было.');
        // Создание ссылки без перезаписи допускает только один повтор с этим ID.
        linkSync(path, path + '.' + retryId);
        unlinkSync(path);
      }
      // Единственный допуск к оплате даже при двух одновременных запусках.
      writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
      logFile = path;
      out(`Пробный заказ ${wanted}, тариф ${pricelist}, ДЦ ${datacenter}, ${price} EUR за день, IPv4 ${ip.field}=${ip.key}, instances_os=${terms.os}`);
      reserve(wanted, terms);
    }),
    waitFor: (wanted, options) => cloud.waitFor(wanted, { ...options, onFound(v) {
      if (before.some(s => s.id === v.id) || v.name !== name) throw Object.assign(Error('ID не принадлежит пробному VPS'), { unconfirmed: true });
      id = v.id;
      out(`Пробный VPS ${name}, id ${id}, состояние ${v.status}`);
      options.onFound(v);
    } }),
    async removeWhenReady(target, options) {
      const current = state.get('rotation')?.server;
      if (!id || id !== target || (current?.provider === 'zomro' && current.id === id)) throw Error('Удаление постороннего VPS заблокировано.');
      return cloud.removeWhenReady(target, options);
    }
  };
  const result = await zomroTest({ cloud: testCloud, orders, protects, run, out, notify: async text => out(text),
    buildTimeoutMs: buildTimeout, sshTimeoutMs: sshTimeout });
  const after = await cloud.servers();
  const previous = before.filter(v => v.status === 'active' && !queued.has(v.id));
  if (previous.some(s => !after.some(v => v.id === s.id))) throw Error('Неполный список VPS после теста. Проверьте кабинет Zomro.');
  if (!result.ok || !id || after.some(v => v.id === id || v.name === name)) {
    throw Error(`Удаление ${name} (id ${id}) ещё не подтверждено. Проверьте кабинет Zomro.`);
  }
  out(`Проверено по списку Zomro. Тестовый VPS ${id} отсутствует.`);
}
try {
  await trial();
  if (logFile) out('ИТОГ=0');
} catch (err) {
  out(err.code === 'EEXIST' ? 'Пробный заказ уже запускался.' : err.message);
  if (logFile) out(err.queuedTest ? `ИТОГ=1 ОЧЕРЕДЬ=${err.queuedTest.id}` : 'ИТОГ=1');
  process.exitCode = 1;
}
NODE

chmod -R a+rX "$work/app"
trial() {
  compose run --rm --no-deps -T -e DATA_DIR=/data -v "$work/app:/app:ro" "${options[@]}" "$@"
}
live node src/cli.js migrate-status
live node src/cli.js schedule
if [[ $mode == check ]]; then
  trial dispatcher node trial.mjs inspect
  echo 'Проверка завершена без покупки.'
  exit 0
fi
trial dispatcher node trial.mjs check | tee "$work/check" | sed '/^OFFER=/d'
offer=$(sed -n 's/^OFFER=//p' "$work/check")
[[ $offer =~ ^[a-f0-9]{64}$ ]] || die 'Не удалось проверить условия заказа.'
echo 'Будет оплачен один VPS. После проверки SSH скрипт запросит его удаление.'
read -r -p 'Для покупки введите BUY, для выхода нажмите Enter: ' answer || exit 1
[[ $answer == BUY ]] || { echo 'Покупка отменена.'; exit 0; }
[[ $(compose ps --status running -q dispatcher) == "$service" ]] || die 'Рабочий диспетчер был перезапущен. Запустите проверку заново.'
container=$(trial -d --name "$name" dispatcher node trial.mjs run "$offer")
echo "Тест запущен в фоне. После разрыва SSH: bash $0 --status"
if docker logs -f "$container"; then show_status streamed; else show_status; fi
last=$(live tail -n 1 "$log")
if [[ $last =~ ИТОГ=1\ ОЧЕРЕДЬ=([0-9]+)$ ]]; then
  die "VPS ${BASH_REMATCH[1]} в очереди на удаление. Автоматической покупки нет. Новая проба потребует BUY."
fi
[[ $last == *ИТОГ=0 ]] || die 'Успех не подтверждён. Проверьте журнал и список VPS, не повторяйте покупку.'
echo 'Тест завершён успешно.'
