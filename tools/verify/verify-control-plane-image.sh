#!/usr/bin/env bash
set -euo pipefail
IMAGE="${1:?Usage: verify-control-plane-image.sh IMAGE}"
PROJECT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
SMOKE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/fastploy-image-proof.XXXXXX")"
SMOKE_NAME="fp-image-proof-$$"
cleanup() {
  for role in app migrate api worker; do
    docker logs "$SMOKE_NAME-$role" >"$SMOKE_DIR/$role.log" 2>&1 || true
  done
  docker rm -fv "$SMOKE_NAME-app" "$SMOKE_NAME-migrate" "$SMOKE_NAME-api" "$SMOKE_NAME-worker" "$SMOKE_NAME-db" \
    >/dev/null 2>&1 || true
  docker volume rm "$SMOKE_NAME-secrets" "$SMOKE_NAME-storage" "$SMOKE_NAME-tmp" >/dev/null 2>&1 || true
  docker network rm "$SMOKE_NAME" >/dev/null 2>&1 || true
  rm -f "$SMOKE_DIR/app.env" "$SMOKE_DIR/db.env"
  rm -rf "$SMOKE_DIR/secrets"
  printf 'Local image proof logs: %s\n' "$SMOKE_DIR"
}
trap cleanup EXIT
POSTGRES_IMAGE=postgres:19.0-alpine3.24@sha256:aa5f1dbf672ed8bedc75f350272ce9614808adb0891aeed17ddcc7178b210cb4
# The registries sometimes drop a connection; every image is pulled, with retries, before anything starts. An image
# this machine already has, such as the one the nightly images job just built, is used as it is.
for image in "$POSTGRES_IMAGE" "$IMAGE" ${FP_TEST_PREVIOUS_IMAGE:+"$FP_TEST_PREVIOUS_IMAGE"}; do
  docker image inspect "$image" >/dev/null 2>&1 && continue
  node "$PROJECT_DIR/tools/retry.mjs" -- docker pull --quiet "$image" >/dev/null
done
umask 077
SMOKE_PASSWORD="$(openssl rand -hex 32)"
cat >"$SMOKE_DIR/db.env" <<EOF
POSTGRES_USER=fastploy
POSTGRES_DB=fastploy
POSTGRES_PASSWORD=$SMOKE_PASSWORD
EOF
cat >"$SMOKE_DIR/app.env" <<EOF
POSTGRES_PASSWORD=$SMOKE_PASSWORD
BETTER_AUTH_SECRET=$(openssl rand -hex 32)
FP_ENCRYPTION_KEY=$(openssl rand -hex 32)
FP_AGENT_GATEWAY_KEY_FILE=/run/secrets/agent-gateway-key
FP_BACKUP_RUNNER_IMAGE=ghcr.io/fastploy/backup-runner@sha256:$(printf '0%.0s' {1..64})
FP_PLATFORM_DOMAIN=apps.example.invalid
FP_CLOUDFLARE_ZONE_ID=$(printf '0%.0s' {1..32})
FP_CLOUDFLARE_DNS_API_TOKEN_FILE=/run/secrets/cloudflare-dns-token
FP_EMAIL_FROM=Fastploy <test@example.invalid>
FP_SMTP_URL=smtp://mail.example.invalid:587
FP_DEAD_MAN_URL=data:,
PUBLIC_URL=http://localhost:3850
EOF
mkdir "$SMOKE_DIR/secrets"
printf '%s' "$(openssl rand -hex 32)" >"$SMOKE_DIR/secrets/agent-gateway-key"
printf '%s' "$(openssl rand -hex 32)" >"$SMOKE_DIR/secrets/cloudflare-dns-token"
docker volume create "$SMOKE_NAME-secrets" >/dev/null
docker volume create "$SMOKE_NAME-storage" >/dev/null
docker volume create "$SMOKE_NAME-tmp" >/dev/null
docker run --rm --network none --entrypoint sh \
  -v "$SMOKE_DIR/secrets:/fixtures:ro" -v "$SMOKE_NAME-secrets:/secrets" \
  "$POSTGRES_IMAGE" \
  -ec 'cp /fixtures/* /secrets/; chmod 600 /secrets/*; chown -R 1001:1001 /secrets'
docker network create "$SMOKE_NAME" >/dev/null
docker run -d --name "$SMOKE_NAME-db" --network "$SMOKE_NAME" --network-alias postgres \
  --env-file "$SMOKE_DIR/db.env" \
  "$POSTGRES_IMAGE" >/dev/null
for attempt in $(seq 1 60); do
  if docker exec "$SMOKE_NAME-db" pg_isready -h 127.0.0.1 -U fastploy >/dev/null 2>&1; then break; fi
  sleep 1
done
# Runs one role of an image as production's Compose file does (deploy/docker-compose.yml): its memory limit, no
# capabilities, the storage both roles share, and the secrets.
run_role() {
  local name="$1" image="$2" memory="$3"
  shift 3
  docker run -d --name "$SMOKE_NAME-$name" --network "$SMOKE_NAME" --init --memory "$memory" \
    --cap-drop ALL --security-opt no-new-privileges:true \
    -v "$SMOKE_NAME-storage:/app/storage" -v "$SMOKE_NAME-tmp:/app/tmp-storage" \
    --env-file "$SMOKE_DIR/app.env" -v "$SMOKE_NAME-secrets:/run/secrets:ro" "$@" "$image" >/dev/null
}
wait_healthy() {
  SMOKE_PORT="$(docker port "$SMOKE_NAME-$1" 3850/tcp | sed 's/.*://')"
  for attempt in $(seq 1 90); do
    if curl -fsS "http://127.0.0.1:$SMOKE_PORT/api/health" >"$SMOKE_DIR/health.json" 2>/dev/null; then return; fi
    sleep 1
  done
  echo "The image's $1 did not become healthy" >&2
  return 1
}
# The previous release, as one process, writes data the new release must keep.
if [ -n "${FP_TEST_PREVIOUS_IMAGE:-}" ]; then
  run_role app "$FP_TEST_PREVIOUS_IMAGE" 2g -p 127.0.0.1::3850
  wait_healthy app
  docker exec "$SMOKE_NAME-db" psql -U fastploy -d fastploy -v ON_ERROR_STOP=1 -c \
    "INSERT INTO \"Parameter\" (name, value, \"updatedAt\") VALUES ('release-upgrade-proof', 'preserve-me', now())" >/dev/null
  docker logs "$SMOKE_NAME-app" >"$SMOKE_DIR/previous-server.log" 2>&1
  docker rm -f "$SMOKE_NAME-app" >/dev/null
fi
# The new release as production runs it: the one-shot migrate step, then the API and the worker, which reaches
# Compute through the API's Agent gateway.
run_role migrate "$IMAGE" 768m --env FP_ROLE=migrate --env DATABASE_CONNECTION_LIMIT=2 --env FP_LOG_FORMAT=json
[ "$(docker wait "$SMOKE_NAME-migrate")" = 0 ] || { echo 'The migrate step failed' >&2; exit 1; }
grep -q 'Database migrated.' <<<"$(docker logs "$SMOKE_NAME-migrate" 2>&1)"
run_role api "$IMAGE" 2g --env FP_ROLE=api --env DATABASE_CONNECTION_LIMIT=10 --env FP_LOG_FORMAT=json \
  --env FP_GATEWAY_INTERNAL_LISTEN_ADDRESS=0.0.0.0:3901 --network-alias fastploy-agent-gateway -p 127.0.0.1::3850
run_role worker "$IMAGE" 1536m --env FP_ROLE=worker --env DATABASE_CONNECTION_LIMIT=10 --env FP_LOG_FORMAT=json \
  --env FP_START_AGENT_GATEWAY=false --env FP_AGENT_GATEWAY_INTERNAL_URL=http://fastploy-agent-gateway:3901
# The previous release's heartbeat is still fresh, so /api/health alone could pass before this worker started: wait
# for this worker's own liveness file, which it touches after its first heartbeat, then for the API.
wait_worker_alive() {
  for _ in $(seq 1 90); do
    if docker exec "$SMOKE_NAME-worker" sh -c 'find /tmp/fastploy-worker-alive -mmin -1 2>/dev/null | grep . >/dev/null'; then
      return
    fi
    sleep 1
  done
  echo "The image's worker did not record that it is alive" >&2
  return 1
}
wait_worker_alive
wait_healthy api
if [ -n "${FP_TEST_PREVIOUS_IMAGE:-}" ]; then
  grep -qx preserve-me <<<"$(docker exec "$SMOKE_NAME-db" psql -U fastploy -d fastploy -tAc \
    "SELECT value FROM \"Parameter\" WHERE name='release-upgrade-proof'")"
fi

curl -fsS "http://127.0.0.1:$SMOKE_PORT/api/health" >"$SMOKE_DIR/health.json"
curl -fsS "http://127.0.0.1:$SMOKE_PORT/auth" >"$SMOKE_DIR/auth.html"
for migration in "$PROJECT_DIR"/prisma/migrations/*/migration.sql; do
  [ -f "$migration" ] || continue
  basename "$(dirname "$migration")"
done | LC_ALL=C sort >"$SMOKE_DIR/expected-migrations.txt"
[ -s "$SMOKE_DIR/expected-migrations.txt" ] || { echo 'No expected migrations found' >&2; exit 1; }
docker exec "$SMOKE_NAME-db" psql -U fastploy -d fastploy -tAc \
  'SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name' \
  >"$SMOKE_DIR/applied-migrations.txt"
diff -u "$SMOKE_DIR/expected-migrations.txt" "$SMOKE_DIR/applied-migrations.txt"
# The worker's container health check finds it alive; neither role loaded the other's work; every log line is JSON.
docker exec "$SMOKE_NAME-worker" sh -c 'find /tmp/fastploy-worker-alive -mmin -1 | grep . >/dev/null'
grep -q '"msg":"Worker started."' <<<"$(docker logs "$SMOKE_NAME-worker" 2>&1)"
# The worker reaches a Server's Agent through the API's gateway, which answers that this Server has no session.
# Captured before matching: under pipefail, `cmd | grep -q` fails with SIGPIPE (141) when grep stops at its match.
gateway_answer="$(docker exec "$SMOKE_NAME-worker" sh -c 'wget -S -O /dev/null \
  --header "Authorization: Bearer $(cat /run/secrets/agent-gateway-key)" \
  http://fastploy-agent-gateway:3901/server/00000000-0000-4000-8000-000000000000/agent/v1/wake 2>&1 || true')"
grep -q 'HTTP/1.1 503' <<<"$gateway_answer"
for role in migrate api worker; do
  docker logs "$SMOKE_NAME-$role" 2>&1 | grep -v '^$' | node -e '
    const lines = require("node:fs").readFileSync(0, "utf8").split("\n").filter(Boolean);
    for (const line of lines) if (JSON.parse(line).role !== process.argv[1]) throw new Error(`Not a ${process.argv[1]} record: ${line}`);
  ' "$role"
done
# The platform release the API registers from the image.
docker exec "$SMOKE_NAME-api" node -e 'JSON.parse(require("node:fs").readFileSync(process.env.FP_RELEASE_MANIFEST_FILE, "utf8"))'
grep -q '"status":"ok"' "$SMOKE_DIR/health.json"
# /auth is the dashboard's page, whose script the API serves too.
grep -q 'id="root"' "$SMOKE_DIR/auth.html"
auth_script="$(grep -o 'src="/assets/[^"]*\.js"' "$SMOKE_DIR/auth.html" | head -n 1 | cut -d\" -f2)"
curl -fsS -o /dev/null "http://127.0.0.1:$SMOKE_PORT$auth_script"
printf 'PASS %s PostgreSQL migrations through %s by the migrate step, the API and the worker, the platform release, production gateway /api/health and /auth\n' \
  "$(wc -l <"$SMOKE_DIR/applied-migrations.txt" | tr -d ' ')" "$(tail -n 1 "$SMOKE_DIR/applied-migrations.txt")"
