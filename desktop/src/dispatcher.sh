# Стандартный проект Compose. При нескольких совпадениях не выбираем контейнер наугад.
ids=$(docker ps --filter label=com.docker.compose.service=dispatcher --format '{{.ID}}')
[[ $ids =~ ^[0-9a-f]{12,64}$ ]] || exit 42
docker exec -i -w /app "$ids" node --input-type=module <<'NOMAD_SNAPSHOT'
