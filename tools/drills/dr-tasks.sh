#!/usr/bin/env bash
# The tasks drill: the real control plane on this machine and one Server
# installed by the real `fastploy-agent install`, as tools/drills/dr-traffic.sh stands up its Server A, run an image
# App's pre-deploy step that succeeds, one that fails (the old version keeps serving), and a command whose exit code
# and output come back, its address a TASK member of the Compute's net.config while it runs.
#
#   tools/drills/dr-tasks.sh <server>     up, the three cases, down; writes $DR_TASKS_WORK/result.txt
#
# The Server must be bare. It is held with flock on /run/fastploy-drill.lock for the whole drill, as the other drills
# hold theirs, and everything here uses ports and names of its own (PostgreSQL on 55462, the API on 3871, the gateway
# on 3870 and 3911 inside, reached from the Server's 127.0.0.1:3850 through an SSH reverse tunnel), so a drill of another slice can
# run its control plane on this machine at the same time.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../.." && pwd)"
work="${DR_TASKS_WORK:-/tmp/dr-tasks}"
label=drill-tasks
domain=fastploy-drill.test
image=docker.io/library/nginx:1.29-alpine
log() { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*" | tee -a "$work/result.txt"; }
fail() { log "FAIL: $*"; exit 1; }
pass() { log "PASS: $*"; }
ssh_to() { ssh -o StrictHostKeyChecking=accept-new -o ProxyCommand="tailscale nc %h %p" "$@"; }
in_cp() { (cd "$root" && source "$work/env.sh" && node_modules/.bin/tsx --env-file=.env.development "$@" 2>/dev/null); }
sql() { docker exec dr-tasks-pg psql -U postgres fastploy -Atc "$1"; }
field() { node -e 'const v=JSON.parse(process.argv[1])[process.argv[2]];console.log(typeof v==="object"?JSON.stringify(v):v)' "$1" "$2"; }

# hold: flock on the Server's drill lock until this script ends, which closes the FIFO the remote side reads.
hold() {
  local fifo="$work/lock"
  rm -f "$fifo" && mkfifo "$fifo"
  ssh_to "root@$server" 'flock -w 3600 /run/fastploy-drill.lock -c "echo held; cat >/dev/null"' <"$fifo" >"$work/lock.out" &
  exec 7>"$fifo"
  for _ in $(seq 3600); do grep -q held "$work/lock.out" 2>/dev/null && return 0; sleep 1; done
  fail "the drill lock on $server was not free within an hour"
}

build() {
  log "building the gateway for this machine, and the Agent, fastploy-init and fastploy-proxy for Linux, with a drill key"
  rm -rf "$work/release" && mkdir -p "$work/release/artifacts"
  (cd "$root/agent" && go build -o "$work/gateway" ./cmd/fastploy-agent-gateway)
  [ -f "$work/release.key" ] || (cd "$root" && node --input-type=module -e \
    "import {generateKeyPair} from './tools/release-signing.mjs'; console.log(await generateKeyPair('$work/release.key'))" \
    >"$work/public.key")
  local version public
  version="$(node -p "require('$root/agent/version.json').version")"
  public="$(cat "$work/public.key")"
  for arch in amd64 arm64; do
    (cd "$root/agent" && GOWORK=off CGO_ENABLED=0 GOOS=linux GOARCH=$arch go build -trimpath -ldflags \
      "-s -w -X main.version=$version -X github.com/fastploy/fastploy/agent/internal/release.drillPublicKey=$public" \
      -o "$work/release/artifacts/fastploy-agent-linux-$arch" ./cmd/fastploy-agent &&
      GOWORK=off CGO_ENABLED=0 GOOS=linux GOARCH=$arch go build -trimpath -ldflags "-s -w" \
        -o "$work/release/artifacts/fastploy-init-linux-$arch" ./cmd/fastploy-init)
    (cd "$root/proxy" && GOWORK=off CGO_ENABLED=0 GOOS=linux GOARCH=$arch go build -trimpath -ldflags "-s -w" \
      -o "$work/release/artifacts/fastploy-proxy-linux-$arch" ./cmd/fastploy-proxy)
  done
  (cd "$root" && RELEASE_SOURCE_SHA="$(git rev-parse HEAD)" node tools/release.mjs manifest "$work/release" >/dev/null &&
    node --input-type=module -e "import {signBytes} from './tools/release-signing.mjs'; import fs from 'node:fs';
      fs.writeFileSync('$work/release/release.json.sig', signBytes(fs.readFileSync('$work/release/release.json'),
        fs.readFileSync('$work/release.key', 'utf8')) + '\n')")
}

control_plane() {
  log "starting PostgreSQL and the control plane"
  docker rm -f dr-tasks-pg >/dev/null 2>&1 || true
  docker run -d --name dr-tasks-pg -e POSTGRES_PASSWORD=drill -e POSTGRES_DB=fastploy \
    -p 127.0.0.1:55462:5432 postgres:18-alpine >/dev/null
  until docker exec dr-tasks-pg pg_isready -U postgres >/dev/null 2>&1; do sleep 1; done
  openssl rand -hex 20 >"$work/cf-token" && chmod 600 "$work/cf-token"
  cat >"$work/env.sh" <<EOF
export NODE_ENV=development FP_ROLE=all PORT=3871 PUBLIC_URL=http://127.0.0.1:3871
export DATABASE_URL=postgresql://postgres:drill@127.0.0.1:55462/fastploy
export FP_AGENT_GATEWAY_BINARY=$work/gateway FP_GATEWAY_LISTEN_ADDRESS=127.0.0.1:3870
export FP_APP_UPSTREAM_URL=http://127.0.0.1:3871 FP_GATEWAY_INTERNAL_LISTEN_ADDRESS=127.0.0.1:3911
export FP_AGENT_GATEWAY_INTERNAL_URL=http://127.0.0.1:3911
export FP_AGENT_GATEWAY_KEY=$(openssl rand -hex 32) FP_ENCRYPTION_KEY=$(openssl rand -hex 32)
export BETTER_AUTH_SECRET=$(openssl rand -hex 32)
export FP_PLATFORM_DOMAIN=$domain FP_CLOUDFLARE_ZONE_ID=$(openssl rand -hex 16) FP_CLOUDFLARE_DNS_API_TOKEN_FILE=$work/cf-token
export FP_ACME_DIRECTORY_URL=http://127.0.0.1:1/directory
export FP_RELEASE_MANIFEST_FILE=$work/release/release.json FP_AGENT_BINARY_DIR=$work/release/artifacts
export FP_STORAGE_ROOT=$work/storage FP_SEED_DEVELOPMENT_ACCOUNT=false FP_ZEELI_VAULT_URL=http://127.0.0.1:1
EOF
  chmod 600 "$work/env.sh"
  (cd "$root" && source "$work/env.sh" && yarn prisma migrate deploy >/dev/null &&
    { nohup node_modules/.bin/tsx --env-file=.env.development src/main.ts >"$work/cp.log" 2>&1 & echo $! >"$work/cp.pid"; })
  until curl -sf -o /dev/null http://127.0.0.1:3870/install.sh; do sleep 2; done
}

up() {
  build
  control_plane
  in_cp tools/drills/dr-traffic-control-plane.ts compute "$label" >"$work/compute"
  log "installing $server"
  nohup ssh -o StrictHostKeyChecking=accept-new -o ProxyCommand="tailscale nc %h %p" -N -o ExitOnForwardFailure=yes \
    -o ServerAliveInterval=10 -R "3850:127.0.0.1:3870" "root@$server" >"$work/tunnel.log" 2>&1 &
  echo $! >"$work/tunnel.pid"
  scp -q -o ProxyCommand="tailscale nc %h %p" "$work/release/artifacts/fastploy-agent-linux-amd64" "root@$server:/root/fastploy-agent-drill"
  local code
  code="$(in_cp tools/drills/dr-traffic-control-plane.ts setup-code "$(cat "$work/compute")")"
  ssh_to "root@$server" "chmod +x /root/fastploy-agent-drill && FASTPLOY_SETUP_CODE=$code FASTPLOY_AGENTS_HOST=agents.$domain \
    /root/fastploy-agent-drill install --agents-url http://127.0.0.1:3850 2>&1 | grep -v 'not shown' | tail -4"
  local tries=0
  until [ "$(sql "select count(*) from \"ComputeNode\" where status='ACTIVE' and 'tasks' = any(capabilities)")" = 1 ]; do
    tries=$((tries + 1)) && [ $tries -lt 120 ] || fail "$server did not become ACTIVE with the tasks capability"
    sleep 5
  done
  pass "$server is ACTIVE and runs tasks"
}

cases() {
  local app first ok failed run
  app="$(in_cp tools/drills/dr-tasks-control-plane.ts app "$(cat "$work/compute")" "$image")"
  first="$(in_cp tools/drills/dr-tasks-control-plane.ts deploy "$app" "")"
  log "first deploy: $first"
  [ "$(field "$first" status)" = DEPLOYED ] || [ "$(field "$first" status)" = APPLIED ] || fail "the first deploy did not finish"

  ok="$(in_cp tools/drills/dr-tasks-control-plane.ts deploy "$app" 'echo migrating; cat /etc/alpine-release; echo done')"
  log "deploy with a pre-deploy step that succeeds: $ok"
  [ "$(field "$ok" status)" != ERROR ] && [ "$(field "$(field "$ok" task)" exitCode)" = 0 ] ||
    fail "the pre-deploy step that succeeds did not let the deploy finish"
  pass "a pre-deploy step that exits 0 ran as a task, and the deploy finished"

  failed="$(in_cp tools/drills/dr-tasks-control-plane.ts deploy "$app" 'echo about to fail >&2; exit 3')"
  log "deploy with a pre-deploy step that fails: $failed"
  [ "$(field "$failed" status)" = ERROR ] && [ "$(field "$failed" failedStage)" = PREDEPLOY ] ||
    fail "the failing pre-deploy step did not fail the deploy"
  [ "$(field "$failed" error)" = "Pre-deploy step failed: the command exited with code 3." ] ||
    fail "the failed deploy's error is not today's wording"
  local serving
  serving="$(sql "select count(*) from replica where \"appId\"='$app' and \"desiredState\"='RUN' and ready and \"deploymentId\"='$(field "$ok" deployment)'")"
  [ "$serving" = 1 ] || fail "the previous version is not serving after the failed step"
  pass "a pre-deploy step that exits 3 failed the deploy at PREDEPLOY, and the previous version kept serving"

  run="$(in_cp tools/drills/dr-tasks-control-plane.ts run "$app" 'echo hello from a task; sleep 20; echo bye >&2; exit 4')"
  log "command run: $run"
  [ "$(field "$run" exitCode)" = 4 ] && [ "$(field "$run" status)" = FAILED ] || fail "the run's exit code did not come back"
  [[ "$(field "$run" output)" == *"hello from a task"* && "$(field "$run" output)" == *bye* ]] || fail "the run's output did not come back"
  [ "$(field "$run" taskMemberWhileRunning)" = true ] || fail "the task's address was not a TASK member of net.config while it ran"
  pass "a command ran as a task: exit code 4 and its output came back, its address a TASK member while it ran"
}

down() {
  log "removing the drill"
  ssh_to "root@$server" '/usr/local/bin/fastploy-agent uninstall --erase-data 2>&1 | tail -2; rm -f /root/fastploy-agent-drill' || true
  [ -f "$work/tunnel.pid" ] && kill "$(cat "$work/tunnel.pid")" 2>/dev/null || true
  [ -f "$work/cp.pid" ] && pkill -P "$(cat "$work/cp.pid")" 2>/dev/null || true
  [ -f "$work/cp.pid" ] && kill "$(cat "$work/cp.pid")" 2>/dev/null || true
  pkill -f "$work/gateway" || true
  docker rm -f dr-tasks-pg >/dev/null 2>&1 || true
}

server="${1:?usage: dr-tasks.sh <server>}"
mkdir -p "$work" && : >"$work/result.txt"
hold
# Only a Server this drill installed is removed: one another drill left installed stays as it is.
[ -z "$(ssh_to "root@$server" 'ls /var/lib/fastploy /root/dr-* 2>/dev/null; pgrep -x fastploy-agent; systemctl list-units --no-legend "dr-*"')" ] ||
  fail "$server is not bare: another drill left it installed"
trap down EXIT
up
cases
