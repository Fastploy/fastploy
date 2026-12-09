#!/usr/bin/env bash
# The control-plane restore drill on this machine: the control plane's PostgreSQL backed up and archived with the real
# deploy/backup.sh, deploy/docker-compose.yml and the control-plane PostgreSQL image (infra/postgres), into MinIO, on a
# stand-in production host: a privileged docker:dind container with Ubuntu's tools (restic, rclone, jq, GNU date).
#
#   1. The host: MinIO, the recovery files, `backup.sh wal-config`, PostgreSQL started by Compose.
#   2. The control plane (tools/drills/dr-33-control-plane.ts) seeds a Compute whose Servers A and B own a Cron job each;
#      `backup.sh scheduled` takes a base backup, tests both restores (the dump, and the base backup with the archive
#      to its end, whose last commit must be under 2 minutes old) and checks the archive.
#   3. The restore point. Then the time the restore loses: A's job moves to B at epoch 2, both Agents apply.
#   4. The host is lost while commits come every second: PostgreSQL killed and its volume deleted. `backup.sh
#      restore` brings the database back from the base backup and the archive to its end on a fresh volume, and the
#      drill measures what was lost: the recovery point.
#   5. `backup.sh restore TIME` takes the database back to the restore point (the data it replaces kept beside it).
#   6. The control plane after the restore: it holds the Compute, sends nothing, adopts the Agents' epochs and
#      generations from their heartbeats, then sends documents that keep the move. The real Agent executor
#      (agent/internal/runtime/testdata/dr33) refuses the restored control plane's stale document for B and takes the
#      caught-up one.
#
#   tools/drills/dr-33-control-plane-restore.sh     writes $DR33_WORK/result.txt (default /tmp/dr-33) and cleans up,
#                                                   unless DR33_KEEP is set
#
# Needs Docker (DOCKER_HOST), Go, and this checkout's node_modules. Everything it starts is named dr-33-<pid>.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
work="${DR33_WORK:-/tmp/dr-33}"
name="dr-33-$$"
image="$name-postgres"
minio_image="pgsty/minio:RELEASE.2026-08-04T00-00-00Z@sha256:b6bfe7239bfc83fb90d31612d9704d86039dd714f7904b3f1ad68f211e602372"
dind_image="docker:29-dind"
password=dr-33-password
rm -rf "$work"
mkdir -p "$work/documents"
log() { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*" | tee -a "$work/result.txt"; }
fail() {
  log "FAIL: $*"
  exit 1
}
pass() { log "PASS: $*"; }
cleanup() {
  [ -z "${DR33_KEEP:-}" ] || return 0
  docker rm --force --volumes "$name" >/dev/null 2>&1 || true
  docker image rm "$image" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# Runs a command on the stand-in host, as root, in /opt/fastploy.
on_host() { docker exec -i -w /opt/fastploy "$name" "$@"; }
compose() { on_host docker compose --project-name fastploy --file compose.yml --file drill.yml --env-file runtime.env --env-file images.env "$@"; }
sql() { on_host sh -c 'docker exec "$(docker ps -q --filter label=com.docker.compose.service=postgres)" psql -U fastploy -d fastploy -tAc "$1"' sh "$1"; }
control_plane() { (cd "$repo" && DATABASE_URL="$database_url" node_modules/.bin/tsx tools/drills/dr-33-control-plane.ts "$@"); }
# Waits up to a minute for a command to succeed.
until_ok() {
  local deadline=$((SECONDS + 60))
  until "$@" >/dev/null 2>&1; do
    [ "$SECONDS" -lt "$deadline" ] || return 1
    sleep 1
  done
}

log "Step 1: the stand-in host"
docker build --quiet --tag "$image" "$repo/infra/postgres" >/dev/null
docker pull --quiet "$minio_image" >/dev/null
docker run --detach --privileged --name "$name" --publish 127.0.0.1::15432 "$dind_image" >/dev/null
until_ok docker exec "$name" docker info || fail 'the stand-in host has no Docker'
docker exec "$name" mkdir -p /opt/fastploy/recovery /opt/fastploy/secrets
on_host sh -c 'apk add --no-cache bash coreutils jq restic rclone >/dev/null'
docker save "$image" "$minio_image" | docker exec -i "$name" docker load >/dev/null
address="$(docker exec "$name" sh -c "ip -4 -o addr show eth0 | awk '{print \$4}' | cut -d/ -f1")"
on_host docker run --detach --name minio --publish 9000:9000 -e MINIO_ROOT_USER=drill \
  -e MINIO_ROOT_PASSWORD=drill-secret "$minio_image" server /data >/dev/null
docker cp "$repo/deploy/backup.sh" "$name:/opt/fastploy/backup.sh"
docker cp "$repo/deploy/docker-compose.yml" "$name:/opt/fastploy/compose.yml"
on_host sh -ec "
  printf '[drill]\ntype = s3\nprovider = Minio\nendpoint = http://$address:9000\naccess_key_id = drill\nsecret_access_key = drill-secret\n' >recovery/rclone.conf
  head -c 32 /dev/urandom | base64 >recovery/key
  printf '$password' >secrets/postgres-password
  chmod 0700 backup.sh
  printf 'POSTGRES_IMAGE=$image\nFASTPLOY_IMAGE=fastploy-unused\n' >images.env
  printf 'services:\n  postgres:\n    ports: [\"15432:5432\"]\n' >drill.yml
  cat >runtime.env <<ENV
FP_CHECKPOINT_REMOTE=drill:fastploy-checkpoints/control-plane
FP_SECRETS_DIR=/opt/fastploy/secrets
FP_WAL_DIR=/opt/fastploy/wal
PUBLIC_URL=https://drill.invalid
FP_BACKUP_RUNNER_IMAGE=unused
FP_POSTGRES_IMAGES=unused
FP_PLATFORM_DOMAIN=drill.invalid
FP_CLOUDFLARE_ZONE_ID=unused
FP_EMAIL_FROM=drill@drill.invalid
FP_DEAD_MAN_URL=https://drill.invalid/ping
FP_CONFIG_REVISION=drill
ENV
"
until_ok on_host rclone --config recovery/rclone.conf mkdir drill:fastploy-checkpoints || fail 'MinIO does not answer'
on_host ./backup.sh wal-config
compose up --detach --wait postgres >/dev/null
# The application's storage, which backup.sh backs up beside the database; only Compose's other services make it.
on_host docker volume create fastploy_fastploy-storage >/dev/null
port="$(docker port "$name" 15432/tcp | head -n 1 | cut -d: -f2)"
database_url="postgresql://fastploy:$password@127.0.0.1:$port/fastploy"
pass "PostgreSQL runs with archive_mode=$(sql 'SHOW archive_mode') and archive_timeout=$(sql 'SHOW archive_timeout')"

log "Step 2: the control plane, its first Agents' documents, and a scheduled backup"
(cd "$repo" && DATABASE_URL="$database_url" node_modules/.bin/prisma migrate deploy >/dev/null)
seeded="$(control_plane seed "$work/state.json")"
log "seed: $seeded"
sql 'CREATE TABLE dr33_commit (at timestamptz NOT NULL DEFAULT clock_timestamp())' >/dev/null
# Commits every second from now on, as the control plane's heartbeats do every 15 seconds.
on_host sh -c 'while [ ! -e /tmp/dr33-stop ]; do docker exec "$(docker ps -q --filter label=com.docker.compose.service=postgres)" \
  psql -U fastploy -d fastploy -qc "INSERT INTO dr33_commit DEFAULT VALUES" >/dev/null 2>&1 || true; sleep 1; done' </dev/null &
committer=$!
on_host ./backup.sh scheduled 2>&1 | tee -a "$work/result.txt"
pass "backup.sh scheduled: base backup, both test restores and the archive check"
log "the archive holds $(on_host rclone --config wal/rclone.conf lsf -R wal: | grep -c '\.zst') WAL files"

log "Step 3: the restore point, then the time the restore will lose"
sleep 3
target="$(sql "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || ' UTC'")"
log "restore point: $target"
sleep 3
moved="$(control_plane lost "$work/state.json")"
log "lost time: $moved"
sleep 40

log "Step 4: the host is lost"
on_host touch /tmp/dr33-stop
wait "$committer" 2>/dev/null || true
last="$(sql "SELECT to_char(max(at) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') FROM dr33_commit")"
on_host sh -c 'docker kill --signal KILL "$(docker ps -q --filter label=com.docker.compose.service=postgres)"' >/dev/null
compose rm --force --volumes postgres >/dev/null
on_host docker volume rm fastploy_postgres-data >/dev/null
log "the last commit before the loss: $last UTC; PostgreSQL killed, its volume deleted"
compose create postgres >/dev/null
on_host ./backup.sh restore 2>&1 | tee -a "$work/result.txt"
compose up --detach --wait postgres >/dev/null
restored="$(sql "SELECT to_char(max(at) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') FROM dr33_commit")"
rpo="$(sql "SELECT round(extract(epoch FROM timestamp '$last' - timestamp '$restored'), 1)")"
log "the last commit restored: $restored UTC; lost: $rpo s of commits"
awk -v rpo="$rpo" 'BEGIN { exit !(rpo < 60) }' || fail "the recovery point is $rpo s, not under a minute"
pass "a lost host loses $rpo s (under a minute)"
[ "$(sql "SELECT \"serverId\" = (SELECT id FROM \"ComputeNode\" WHERE name = 'dr-33-b') FROM workload_ownership WHERE workload = 'cron:nightly'")" = t ] ||
  fail 'the restore to the end lost the move'

log "Step 5: back to the restore point"
compose stop postgres >/dev/null
on_host ./backup.sh restore "$target" 2>&1 | tee -a "$work/result.txt"
compose up --detach --wait postgres >/dev/null
[ "$(sql "SELECT epoch FROM workload_ownership WHERE workload = 'cron:nightly'")" = 1 ] || fail 'the restore did not go back'
kept="$(on_host sh -c 'ls "$(docker volume inspect --format "{{.Mountpoint}}" fastploy_postgres-data)/18"')"
log "the data directory it replaced is kept: $(tr '\n' ' ' <<<"$kept")"
pass "the database is back at the restore point: the job is A's at epoch 1"

log "Step 6: the restored control plane and its Agents"
report="$(control_plane restored "$work/state.json" "$work/documents")"
log "control plane: $report"
# The last line is the report; the lines before it are the control plane's own log.
jq -e '.detected and .held and (.sentWhileHeld.a == []) and (.sentWhileHeld.b == [])
  and (.renewalWhileHeld == {revision: null, epochs: []}) and (.releasedBeforeB == [])
  and (.ownerAfterAdoption.epoch == 2) and (.released | length == 1)
  and (.caughtUp.ownership | map(.workload) | index("cron:nightly") != null)
  and (.aOwnership | map(.workload) | index("cron:nightly") == null)
  and (.moved | length == 1) and (.moved[0].epoch == 2)
  and (.sentAfter.b | index("workloads.desired") != null)' <<<"$(tail -n 1 <<<"$report")" >/dev/null ||
  fail 'the restored control plane did not hold, adopt and keep the move as DR-33 wants'
pass "the control plane held the Compute, adopted B's epoch 2 and generation, and keeps the move; A is told it moved"
agent="$(cd "$repo/agent" && go run ./internal/runtime/testdata/dr33 "$work/documents")" || fail "the Agent: $agent"
log "Agent B: $agent"
pass "Agent B refused the restored control plane's older document and took the caught-up one"
log "DR-33 passed"
