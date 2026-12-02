#!/usr/bin/env bash
# Переезд «Nomad VPN» на этот сервер из бэкапа (server/README.md, «Переезд на новый VPS»).
#
# Запуск на НОВОМ сервере (Ubuntu 22.04/24.04 или Debian 12) под root, из клона репозитория:
#   bash ~/sub-website/server/scripts/restore.sh ~/family-vpn-ГГГГ-ММ-ДД.tar.gz.age
# Учения на временном VPS (рабочий сервер не затрагивается: бот и сторож DuckDNS здесь выключены,
# имена не переносятся):
#   bash ~/sub-website/server/scripts/restore.sh --drill ~/family-vpn-ГГГГ-ММ-ДД.tar.gz.age
# --yes — перенести имена DuckDNS без вопроса в конце (так запускает его scripts/windows/migrate.ps1).
#
# Плановая смена сервера диспетчером (dispatcher/, docs/PLAN.md, раздел 15) — в два приёма:
#   --prepare  заранее, пока старый сервер работает: программы, фаервол, AmneziaWG с ключами из
#              бэкапа, образ портала. Портал, бот и Caddy НЕ запускаются, имена не трогаются;
#   --finish   после заморозки старого сервера, с его финальным бэкапом: база, портал, имена DuckDNS,
#              Caddy (с прежними сертификатами, если передан --caddy). Без вопросов (как --yes).
# --key-file ФАЙЛ — закрытый ключ age из файла вместо ввода с клавиатуры; файл удаляется сразу после
#                   чтения. --caddy ФАЙЛ — сертификаты Caddy (caddy.tar.gz.age, тем же ключом).
# --backup-public-key-file ФАЙЛ — доверенный открытый ключ Ed25519 (SPKI DER base64).
# --backup-signing-key-file ФАЙЛ — отдельно переданный закрытый ключ для будущих бэкапов.
# --allow-unsigned-backup — явное ручное восстановление старого архива без подписи.
#
# Что делает:
#   1. ставит Docker, age, jq, git и ufw, если их нет;
#   2. расшифровывает бэкап закрытым ключом age (спросит его, на экране он не появится);
#   3. создаёт пользователя deploy и открывает в фаерволе SSH, 80/443 и UDP-порт AmneziaWG;
#   4. ставит AmneziaWG с тем же портом и подсетью, что на старом сервере;
#   5. разворачивает портал с прежними .env и базой;
#   6. возвращает в AmneziaWG прежние ключи сервера и клиентов — ключи у семьи не меняются;
#   7. по вашему подтверждению направляет имена DuckDNS на этот сервер и включает HTTPS.
# Расшифрованный бэкап удаляется в конце, даже если что-то пошло не так. Запускать можно повторно.

set -euo pipefail
umask 077

PROTOCOLS_REPO=https://github.com/kyoresuas/amnezia-protocols.git
# Проверенная версия установщика AmneziaWG (protocols/awg: --port, --subnet, --cidr; start.sh
# берёт подсеть из awg0.conf). Он работает от root — обновлять, только прочитав изменения.
PROTOCOLS_REF=9c6e9b6198b9a844682615e79f401f7ac327134e

DEPLOY_USER=${DEPLOY_USER:-deploy}
DEPLOY_HOME=${DEPLOY_HOME:-/home/$DEPLOY_USER}
WORK=${WORK_DIR:-/root/family-vpn-restore}
PROTOCOLS_DIR=${PROTOCOLS_DIR:-/opt/amnezia-protocols}
DOCKER_SOCK=${DOCKER_SOCK:-/var/run/docker.sock}
REPO_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
APP=$DEPLOY_HOME/family-vpn
AWG=amnezia-awg2

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  R=$'\033[0m' BOLD=$'\033[1m' GREEN=$'\033[32m' YELLOW=$'\033[33m' CYAN=$'\033[36m' RED=$'\033[31m'
else
  R="" BOLD="" GREEN="" YELLOW="" CYAN="" RED=""
fi
STEP="подготовка"
FAILED=""
DIED=0
DNS_PHASE=before-request
step() { STEP=$*; printf '\n%s\n' "${BOLD}${CYAN}▶ $*${R}"; }
ok()   { printf '  %s\n' "${GREEN}✓${R} $*"; }
warn() { printf '  %s\n' "${YELLOW}⚠${R} $*"; }
die()  { DIED=1; printf '%s\n' "${RED}✗ $*${R}" >&2; exit 1; }

# Какая команда не выполнилась — чтобы при остановке назвать её, а не молча выйти
trap '[ -n "$FAILED" ] || FAILED=$BASH_COMMAND' ERR
on_exit() {
  local code=$?
  # расшифрованный бэкап и ключ не остаются на диске ни при успехе, ни при ошибке
  rm -rf "$WORK"
  if [ "$code" -ne 0 ]; then printf 'DNS_PHASE %s\n' "$DNS_PHASE"; fi
  if [ "$code" -ne 0 ] && [ "$DIED" -eq 0 ]; then
    printf '%s\n' "${RED}✗ Остановка на шаге «$STEP»: не выполнилась команда «${FAILED:-?}» (код $code).${R}" >&2
    printf '%s\n' "  Причина — в сообщениях выше. Скрипт можно запустить снова с тем же файлом бэкапа." >&2
  fi
}
trap on_exit EXIT

# --ansi never: без перерисовки экрана — иначе индикатор docker compose стирает строки с ошибками.
# Команды портала — через node напрямую: npm run -s прячет собственные ошибки npm.
compose() {
  (cd "$APP" && docker compose --ansi never "$@") && return 0
  FAILED="docker compose $*"
  # контейнер не запустился — состояние и последние строки журналов, пока сервер ещё есть:
  # диспетчер при неудаче удаляет новый сервер, и причина уходила бы вместе с ним
  if [[ "${1:-}" =~ ^(up|run|exec)$ ]]; then
    printf '    Контейнеры:\n' >&2
    (cd "$APP" && docker compose --ansi never ps -a --format '{{.Service}}: {{.Status}}' 2>&1 | sed 's/^/      /' >&2) || true
    for service in amnezia-api portal; do
      printf '    Журнал %s:\n' "$service" >&2
      (cd "$APP" && docker compose --ansi never logs --no-color --no-log-prefix --tail 15 "$service" 2>&1 | sed 's/^/      /' >&2) || true
    done
  fi
  return 1
}
PORTAL_CLI=(node --disable-warning=ExperimentalWarning src/cli.js)
cli() { compose exec -T portal "${PORTAL_CLI[@]}" "$@"; }
# Ключи сервера VPN из бэкапа — разовым контейнером портала, пока сам портал не запущен: иначе он
# сразу после запуска сам обращается к amnezia-api (учёт трафика), и восстановление с ним
# сталкивалось — amnezia-api отвечал «Непредвиденная ошибка» (переезд 25.11.2026). Восстановление
# можно повторять: те же ключи записываются заново. Три попытки с паузой.
restore_vpn() {
  local attempt
  for attempt in 1 2 3; do
    if compose run --rm --no-deps -T portal "${PORTAL_CLI[@]}" restore-vpn < "$WORK/amnezia.json"; then
      FAILED=""
      return 0
    fi
    [ "$attempt" -lt 3 ] || return 1
    warn "Ключи не восстановились (попытка $attempt из 3) — жду 20 с и повторяю"
    sleep 20
  done
}

DRILL=0
YES=0
PREPARE=0
FINISH=0
KEY_FILE=""
CADDY=""
BACKUP_PUBLIC_KEY_FILE=""
SIGNING_KEY_FILE=""
ALLOW_UNSIGNED=0
while [ $# -gt 0 ]; do
  case "$1" in
    --drill) DRILL=1; shift ;;
    --yes) YES=1; shift ;;
    --prepare) PREPARE=1; shift ;;
    --finish) FINISH=1; YES=1; shift ;;
    --key-file) KEY_FILE=${2:-}; shift 2 || die "--key-file: укажите файл" ;;
    --caddy) CADDY=${2:-}; shift 2 || die "--caddy: укажите файл" ;;
    --backup-public-key-file) BACKUP_PUBLIC_KEY_FILE=${2:-}; shift 2 || die "--backup-public-key-file: укажите файл" ;;
    --backup-signing-key-file) SIGNING_KEY_FILE=${2:-}; shift 2 || die "--backup-signing-key-file: укажите файл" ;;
    --allow-unsigned-backup) ALLOW_UNSIGNED=1; shift ;;
    *) break ;;
  esac
done

[ "$(id -u)" -eq 0 ] || die "Запустите от root: bash $0 [--drill] [--yes] <файл бэкапа>"
[ $((DRILL + PREPARE + FINISH)) -le 1 ] || die "--drill, --prepare и --finish вместе не запускаются"
BACKUP=${1:-}
[ -n "$BACKUP" ] && [ -f "$BACKUP" ] || die "Укажите файл бэкапа: bash $0 ~/family-vpn-ГГГГ-ММ-ДД.tar.gz.age"
BACKUP=$(realpath "$BACKUP")
[ -z "$KEY_FILE" ] || [ -f "$KEY_FILE" ] || die "Нет файла ключа: $KEY_FILE"
[ -z "$CADDY" ] || [ -f "$CADDY" ] || die "Нет файла сертификатов Caddy: $CADDY"
[ -z "$BACKUP_PUBLIC_KEY_FILE" ] || [ -f "$BACKUP_PUBLIC_KEY_FILE" ] || die "Нет файла доверенного ключа подписи"
[ -z "$SIGNING_KEY_FILE" ] || [ -f "$SIGNING_KEY_FILE" ] || die "Нет файла закрытого ключа подписи"
# сервер уже подготовлен (--prepare): программы стоят, AmneziaWG поднят
PREPARED=$APP/.prepared
[ -f "$REPO_DIR/server/docker-compose.yml" ] || die "Скрипт запускается из клона репозитория: server/scripts/restore.sh"
command -v apt-get >/dev/null || die "Нужен Ubuntu или Debian (apt-get)"

step "1/7 Программы: Docker, age, jq, git, ufw"
export DEBIAN_FRONTEND=noninteractive
if [ "$FINISH" -eq 1 ] && [ -f "$PREPARED" ]; then
  ok "Сервер подготовлен заранее ($(cat "$PREPARED")) — программы уже стоят"
else
apt-get update -qq
apt-get install -y -qq ca-certificates curl git age jq ufw openssl python3 >/dev/null
if ! command -v docker >/dev/null; then
  # официальный установщик Docker: docker-ce и docker compose
  curl -fsSL https://get.docker.com -o /tmp/get-docker.sh
  sh /tmp/get-docker.sh >/dev/null
  rm -f /tmp/get-docker.sh
fi
docker compose version >/dev/null 2>&1 \
  || apt-get install -y -qq docker-compose-plugin >/dev/null 2>&1 \
  || apt-get install -y -qq docker-compose-v2 >/dev/null 2>&1 \
  || true
docker compose version >/dev/null 2>&1 || die "Не удалось поставить docker compose"
# образ портала docker compose собирает через buildx; без него — предупреждение про Bake
docker buildx version >/dev/null 2>&1 \
  || apt-get install -y -qq docker-buildx-plugin >/dev/null 2>&1 \
  || apt-get install -y -qq docker-buildx >/dev/null 2>&1 \
  || warn "docker buildx не поставился — образ соберётся встроенным сборщиком"
ok "$(docker --version)"
fi

step "2/7 Расшифровка бэкапа"
rm -rf "$WORK"
mkdir -p "$WORK"
chmod 700 "$WORK"
KEY=""
if [ -n "$KEY_FILE" ]; then
  # ключ из файла (диспетчер): файл удаляется сразу после чтения
  KEY=$(grep -m 1 '^AGE-SECRET-KEY-1' "$KEY_FILE" | tr -d '[:space:]' || true)
  rm -f "$KEY_FILE"
else
  printf 'Вставьте закрытый ключ age — строку AGE-SECRET-KEY-1… из менеджера паролей (на экране не появится): '
  # можно вставить и все три строки из age-keygen: строки-комментарии «# …» пропускаются
  while IFS= read -rs LINE; do
    LINE=$(printf '%s' "$LINE" | tr -d '[:space:]')
    case "$LINE" in
      "" | "#"*) continue ;;
      *) KEY=$LINE; break ;;
    esac
  done
  unset LINE
  echo
fi
[[ "$KEY" == AGE-SECRET-KEY-1* ]] || die "Это не закрытый ключ age: нужна строка, которая начинается с AGE-SECRET-KEY-1"
printf '%s\n' "$KEY" > "$WORK/key"
unset KEY
if ! age -d -i "$WORK/key" -o "$WORK/backup.tar.gz" "$BACKUP" 2> "$WORK/age.err"; then
  die "Бэкап не расшифровался ($(head -n 1 "$WORK/age.err")): ключ от другой пары или файл повреждён"
fi
if [ -n "$CADDY" ] && ! age -d -i "$WORK/key" -o "$WORK/caddy.tar.gz" "$CADDY" 2> "$WORK/age.err"; then
  die "Сертификаты Caddy не расшифровались ($(head -n 1 "$WORK/age.err"))"
fi
rm -f "$WORK/key" "$WORK/age.err"
VERIFY=(--backup "$WORK/backup.tar.gz" --out "$WORK")
[ -z "$CADDY" ] || VERIFY+=(--caddy "$WORK/caddy.tar.gz")
[ -z "$BACKUP_PUBLIC_KEY_FILE" ] || VERIFY+=(--public-key "$BACKUP_PUBLIC_KEY_FILE")
[ -z "$SIGNING_KEY_FILE" ] || VERIFY+=(--signing-key "$SIGNING_KEY_FILE")
[ "$ALLOW_UNSIGNED" -eq 0 ] || VERIFY+=(--allow-unsigned)
python3 "$REPO_DIR/server/scripts/verify-backup.py" "${VERIFY[@]}" || die "Архив не прошёл проверку"
rm -f "$WORK/backup.tar.gz" "$WORK/caddy.tar.gz"
for file in env amnezia.json portal.sqlite; do
  [ -s "$WORK/$file" ] || die "В бэкапе нет файла $file"
done

setting() { sed -n "s/^$1=//p" "$WORK/env" | tail -n 1; }
PORTAL_HOST=$(setting PORTAL_HOST)
VPN_HOST=$(setting VPN_HOST)
[ -n "$PORTAL_HOST" ] && [ -n "$VPN_HOST" ] || die "В настройках из бэкапа нет PORTAL_HOST или VPN_HOST"
WG_CONF=$(jq -r '.amneziaWg3.wgConfig // empty' "$WORK/amnezia.json")
[ -n "$WG_CONF" ] || die "В бэкапе нет ключей AmneziaWG"
AWG_PORT=$(sed -n 's/^[[:space:]]*ListenPort[[:space:]]*=[[:space:]]*\([0-9][0-9]*\).*/\1/p' <<< "$WG_CONF" | head -n 1)
AWG_ADDRESS=$(sed -n 's/^[[:space:]]*Address[[:space:]]*=[[:space:]]*\([^,[:space:]]*\).*/\1/p' <<< "$WG_CONF" | head -n 1)
[[ "$AWG_PORT" =~ ^[0-9]+$ ]] || die "В awg0.conf из бэкапа нет ListenPort"
[[ "$AWG_ADDRESS" =~ ^[0-9.]+/[0-9]+$ ]] || die "В awg0.conf из бэкапа нет Address"
AWG_SUBNET=${AWG_ADDRESS%/*}
AWG_CIDR=${AWG_ADDRESS#*/}
SERVER_KEY=$(jq -r '.amneziaWg3.serverPublicKey' "$WORK/amnezia.json")
# клиенты — ключи в разделах [Peer] awg0.conf; в таблице клиентов бывают записи удалённых устройств
EXPECTED_PEERS=$(sed -n 's/^[[:space:]]*PublicKey[[:space:]]*=[[:space:]]*\([^[:space:]]\+\).*/\1/p' <<< "$WG_CONF" | LC_ALL=C sort -u)
CLIENTS=$(grep -c . <<< "$EXPECTED_PEERS" || true)
check_live_peers() {
  local peers count
  peers=$(docker exec "$AWG" awg show awg0 peers | LC_ALL=C sort -u) || die "Не удалось получить список ключей AmneziaWG"
  count=$(grep -c . <<< "$peers" || true)
  [ "$count" -eq "$CLIENTS" ] || die "В AmneziaWG ключей клиентов $count, а в бэкапе $CLIENTS — смотрите docker logs $AWG"
  [ "$peers" = "$EXPECTED_PEERS" ] || die "Набор ключей в AmneziaWG не совпадает с бэкапом"
}
OTHER=$(jq -r '[.protocols[] | select(. != "amneziawg3")] | join(", ")' "$WORK/amnezia.json")
ok "Бэкап от $(jq -r '.generatedAt' "$WORK/amnezia.json")"
ok "Портал: $PORTAL_HOST, VPN: $VPN_HOST"
ok "AmneziaWG: порт $AWG_PORT/udp, подсеть $AWG_ADDRESS, клиентов $CLIENTS"
[ -z "$OTHER" ] || warn "В бэкапе есть ещё $OTHER — скрипт восстанавливает только AmneziaWG"

step "3/7 Пользователь $DEPLOY_USER и фаервол"
id "$DEPLOY_USER" >/dev/null 2>&1 || adduser --disabled-password --gecos "" "$DEPLOY_USER" >/dev/null
usermod -aG docker "$DEPLOY_USER"
# порт SSH, через который вы сейчас подключены: его нельзя закрыть
SSH_PORT=$(awk '{print $4}' <<< "${SSH_CONNECTION:-}")
SSH_PORT=${SSH_PORT:-22}
ufw allow "$SSH_PORT/tcp" >/dev/null
ufw allow 80,443/tcp >/dev/null
ufw allow 443/udp >/dev/null
ufw allow "$AWG_PORT/udp" >/dev/null
ufw --force enable >/dev/null
ok "Открыты: SSH $SSH_PORT/tcp, 80 и 443/tcp, 443/udp, AmneziaWG $AWG_PORT/udp"

step "4/7 AmneziaWG"
if docker ps -a --format '{{.Names}}' | grep -qx "$AWG"; then
  docker port "$AWG" | grep -q "^$AWG_PORT/udp" \
    || die "Контейнер $AWG уже есть, но с другим портом. Удалите его (docker rm -f $AWG) и запустите скрипт снова"
  ok "Контейнер $AWG уже есть — ключи в нём заменятся прежними"
else
  # установщик и его файлы для образа AmneziaWG — с обычными правами, не umask 077
  (
    umask 022
    [ -d "$PROTOCOLS_DIR/.git" ] || git clone -q "$PROTOCOLS_REPO" "$PROTOCOLS_DIR"
    git -C "$PROTOCOLS_DIR" checkout -q --detach "$PROTOCOLS_REF"
    bash "$PROTOCOLS_DIR/install.sh" awg --port "$AWG_PORT" --subnet "$AWG_SUBNET" --cidr "$AWG_CIDR"
  )
fi

step "5/7 Портал с прежними настройками и базой"
mkdir -p "$APP"
cp -r "$REPO_DIR/server/." "$APP/"
# Файлы портала — читаемые для всех: из них собирается образ, а портал в нём работает не от root.
# Иначе umask 077 этого скрипта оставил бы их только для root, и в контейнере был бы EACCES.
# .env и его копии не трогаем: в них секреты.
find "$APP" -name '.env*' -prune -o -exec chmod u=rwX,go=rX {} +
[ -d "$DEPLOY_HOME/sub-website" ] || cp -a "$REPO_DIR" "$DEPLOY_HOME/sub-website"
[ ! -f "$APP/.env" ] || cp -p "$APP/.env" "$APP/.env.before-restore"
# DOCKER_GID и DOCKER_API_VERSION у каждого сервера свои
sed -e "s|^DOCKER_GID=.*|DOCKER_GID=$(stat -c '%g' "$DOCKER_SOCK")|" \
    -e "s|^DOCKER_API_VERSION=.*|DOCKER_API_VERSION=$(docker version --format '{{.Server.APIVersion}}')|" \
    "$WORK/env" > "$APP/.env"
chmod 600 "$APP/.env"
if [ "$DRILL" -eq 0 ] && [ -f "$WORK/signing-key" ]; then
  printf '\nBACKUP_SIGNING_KEY=%s\n' "$(cat "$WORK/signing-key")" >> "$APP/.env"
fi
if [ "$DRILL" -eq 1 ]; then
  # учения: без бота, сторожа и ЮKassa — иначе этот сервер спорил бы с рабочим за бота и имена
  # DuckDNS и сам выдавал бы доступ по оплатам
  sed -i -e 's|^TELEGRAM_BOT_TOKEN=.*|TELEGRAM_BOT_TOKEN=|' -e 's|^DUCKDNS_TOKEN=.*|DUCKDNS_TOKEN=|' \
    -e 's|^YOOKASSA_SHOP_ID=.*|YOOKASSA_SHOP_ID=|' -e 's|^YOOKASSA_SECRET_KEY=.*|YOOKASSA_SECRET_KEY=|' "$APP/.env"
  ok "Учения: бот Telegram, сторож DuckDNS и ЮKassa на этом сервере выключены"
fi
chown -R "$DEPLOY_USER:$DEPLOY_USER" "$APP" "$DEPLOY_HOME/sub-website"
compose build portal

if [ "$PREPARE" -eq 1 ]; then
  # Подготовка: только AmneziaWG с прежними ключами — портал, бот и Caddy пока работают на старом
  # сервере. Ключи — через разовый контейнер портала, сам портал не запускается.
  compose up -d amnezia-api
  step "6/7 Прежние ключи сервера VPN (подготовка)"
  restore_vpn
  docker restart "$AWG" >/dev/null
  ACTUAL_KEY=""
  for _ in $(seq 1 15); do
    ACTUAL_KEY=$(docker exec "$AWG" awg show awg0 public-key 2>/dev/null || true)
    [ -z "$ACTUAL_KEY" ] || break
    sleep 2
  done
  [ "$ACTUAL_KEY" = "$SERVER_KEY" ] || die "У AmneziaWG не прежний ключ сервера (${ACTUAL_KEY:-нет ответа})"
  check_live_peers
  date -u '+%Y-%m-%d %H:%M UTC' > "$PREPARED"
  printf '\n%s\n' "${BOLD}${GREEN}Сервер подготовлен.${R} AmneziaWG — с прежним ключом сервера, образ портала собран."
  printf '%s\n' "Портал, бот и Caddy не запущены, имена DuckDNS не тронуты. Дальше — --finish с финальным бэкапом."
  exit 0
fi
# мимо обёртки compose: неудача здесь ожидаема и не должна попасть в сообщение об остановке
(cd "$APP" && docker compose stop portal caddy) >/dev/null 2>&1 || true
# база — на том портала; владелец — пользователь node, от которого работает портал
compose run --rm --no-deps -T -u root --entrypoint sh -v "$WORK:/restore:ro" portal -c \
  'cp /restore/portal.sqlite /data/portal.sqlite && rm -f /data/portal.sqlite-wal /data/portal.sqlite-shm && chown node:node /data/portal.sqlite && chmod 600 /data/portal.sqlite'
# забыть состояние старого сервера: сторож не тронет DuckDNS до шага 7, бэкап подождёт ключей
compose run --rm --no-deps -T portal "${PORTAL_CLI[@]}" restored
compose up -d amnezia-api

step "6/7 Прежние ключи сервера VPN"
restore_vpn
# start.sh поднимает интерфейс заново: прежний закрытый ключ, подсеть и правила NAT
docker restart "$AWG" >/dev/null
ACTUAL_KEY=""
for _ in $(seq 1 15); do
  ACTUAL_KEY=$(docker exec "$AWG" awg show awg0 public-key 2>/dev/null || true)
  [ -z "$ACTUAL_KEY" ] || break
  sleep 2
done
[ "$ACTUAL_KEY" = "$SERVER_KEY" ] \
  || die "У AmneziaWG не прежний ключ сервера (${ACTUAL_KEY:-нет ответа}) — ключи семьи с ним не подключатся. Смотрите docker logs $AWG"
# все ключи из бэкапа, и действующие, и на паузе: awg show peers видит каждый, даже без адреса
check_live_peers
ok "Ключ сервера прежний, клиентов в AmneziaWG: $CLIENTS из $CLIENTS"
# портал — с прежними ключами; Caddy — только после переноса имён: иначе Let's Encrypt откажет и
# временно заблокирует выпуск
compose up -d portal
ok "Портал запущен"
# служба перезагрузки по команде из бота и админки — том данных уже есть
bash "$APP/scripts/install-reboot.sh"
# доступ диспетчера в РФ к бэкапу, если он есть в .env (dispatcher/README.md)
bash "$APP/scripts/install-dispatcher-key.sh"

if [ "$DRILL" -eq 1 ]; then
  printf '\n%s\n' "${BOLD}${GREEN}Учения пройдены.${R} Бэкап расшифрован, AmneziaWG поднят с прежним ключом сервера,"
  printf '%s\n' "портал запущен с прежней базой. Имена DuckDNS и бот не тронуты. Удалите этот VPS."
  exit 0
fi

step "7/7 Имена DuckDNS и HTTPS"
(cd "$APP" && docker compose --ansi never exec -T portal "${PORTAL_CLI[@]}" duckdns) || true
if [ "$YES" -eq 1 ]; then
  ANSWER=y
else
  printf '\nНаправить %s на этот сервер сейчас? После этого старый сервер нужно выключить. [y/N] ' "$VPN_HOST"
  read -r ANSWER || ANSWER=""
fi
if [[ "$ANSWER" =~ ^[yYдД] ]]; then
  printf 'DNS_NAMES %s %s\n' "$PORTAL_HOST" "$VPN_HOST"
  DNS_PHASE=requested
  cli duckdns --takeover
  DNS_PHASE=accepted
  printf 'DNS_PHASE %s\n' "$DNS_PHASE"
  if [ -d "$WORK/caddy-files" ]; then
    # прежние сертификаты: Let's Encrypt выпускает не больше 5 одинаковых в неделю
    compose run --rm --no-deps -T -u root --entrypoint sh -v "$WORK/caddy-files:/restore:ro" caddy -c 'cp -a /restore/. /data/'
    ok "Сертификаты Caddy — со старого сервера"
  fi
  compose up -d caddy
  ok "Имена ведут сюда, Caddy выпустит сертификат для $PORTAL_HOST за минуту-две"
  TAKEN=1
else
  warn "Имена не тронуты. Когда будете готовы, под $DEPLOY_USER:"
  printf '    cd ~/family-vpn && docker compose exec portal npm run -s cli -- duckdns --takeover && docker compose up -d\n'
  TAKEN=0
fi

rm -f "$PREPARED"
printf '\n%s\n' "${BOLD}${GREEN}Готово.${R} Дальше:"
printf '  1. Старый сервер, если он ещё работает, выключите: там cd ~/family-vpn && docker compose down && docker stop %s.\n' "$AWG"
printf '     Иначе бот будет работать на двух серверах сразу.\n'
[ "$TAKEN" -eq 0 ] || printf '  2. На телефоне выключите и включите VPN — ключи прежние. Семье — то же самое.\n'
printf '  3. Бот: /status. Бэкап с этого сервера придёт в течение 10 минут.\n'
printf '  4. Дальнейшие команды — под %s: su - %s, файлы в ~/family-vpn.\n' "$DEPLOY_USER" "$DEPLOY_USER"
printf '  5. Если настроена выкладка из GitHub — обновите секрет SERVER_KNOWN_HOSTS (ssh-keyscan %s).\n' "$PORTAL_HOST"
