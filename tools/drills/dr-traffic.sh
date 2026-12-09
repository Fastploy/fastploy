#!/usr/bin/env bash
# The traffic drill: the real control plane deploys an image App to two
# Servers ten times while a load generator sends 200 requests per second over HTTPS through a Server's fastploy-proxy
# and keeps WebSockets open; no request may fail, and a WebSocket on a Replica that leaves the rotation is closed only
# after the drain time.
#
#   tools/drills/dr-traffic.sh up <public server> <test bed>   build, start the control plane, install both Servers
#   tools/drills/dr-traffic.sh run                             the App, its first deploy, then ten under load
#   tools/drills/dr-traffic.sh down                            remove everything up added
#
# Unlike the runtime's other drills, no stand-in answers the Agents: on this machine a throwaway PostgreSQL 18 in
# Docker with every migration, and `src/main.ts` (API, worker and the Agent gateway on 127.0.0.1:3850), with a release
# built here and signed with a drill key the drill's Agents trust (`release.drillPublicKey`, as the Agent update drill's). Server A is
# <public server>, bare, with a public address; Server B is a drill guest on <test bed> (tools/drills/guest.mjs) behind
# br-nat-a's NAT. Each reaches the gateway at its own 127.0.0.1:3850 through an SSH reverse tunnel (the Agent speaks
# plain HTTP only to a loopback address; B's goes through a relay on the test bed's bridge), and is installed by the
# real `fastploy-agent install` with a setup code, signing for agents.<platform domain>. The platform domain is a
# drill one with no DNS behind it: the Compute's wildcard certificate comes from a drill CA made here and is kept as
# an issued certificate the worker never orders, and the load generator connects to A's address with the hostname in
# SNI. The outside probe needs Cloudflare's view of the Server, so A's address is given as the one seen at enrollment.
# The load generator runs on the test bed, which reaches A's public address over the internet as visitors do; from a
# home connection, its own drops would drown the drill's.
#
# The App is docker.io/jmalloc/echo-server with two Replicas and a Route on web.<compute domain>; the load generator
# is proxy/internal/loadtest/testdata/dr-load. `run` writes $DR_TRAFFIC_WORK/result.json and fails when a request
# failed or a WebSocket closed before its Replica's drain time passed. Run it from a checkout with Go, Node, Docker
# (DOCKER_HOST may point at OrbStack's socket) and OpenSSL; machines are reached with `tailscale ssh root@<name>`.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../.." && pwd)"
work="${DR_TRAFFIC_WORK:-/tmp/dr-traffic}"
guest=dr-traffic-b
label=drill-traffic
domain=fastploy-drill.test
image=docker.io/jmalloc/echo-server:latest
deploys="${DR_TRAFFIC_DEPLOYS:-10}"
rate="${DR_TRAFFIC_RATE:-200}"
log() { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }
pass() { log "PASS: $*"; }
ssh_to() { ssh -o StrictHostKeyChecking=accept-new -o ProxyCommand="tailscale nc %h %p" "$@"; }
cp_tool() { (cd "$root" && source "$work/env.sh" && node_modules/.bin/tsx --env-file=.env.development \
  tools/drills/dr-traffic-control-plane.ts "$@" 2>/dev/null); }
sql() { docker exec dr-traffic-pg psql -U postgres fastploy -Atc "$1"; }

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
  (cd "$root/proxy" && GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -o "$work/dr-load-linux" ./internal/loadtest/testdata/dr-load)
}

control_plane() {
  log "starting PostgreSQL and the control plane"
  docker rm -f dr-traffic-pg >/dev/null 2>&1 || true
  docker run -d --name dr-traffic-pg -e POSTGRES_PASSWORD=drill -e POSTGRES_DB=fastploy \
    -p 127.0.0.1:55432:5432 postgres:18-alpine >/dev/null
  until docker exec dr-traffic-pg pg_isready -U postgres >/dev/null 2>&1; do sleep 1; done
  openssl rand -hex 20 >"$work/cf-token" && chmod 600 "$work/cf-token"
  cat >"$work/env.sh" <<EOF
export NODE_ENV=development FP_ROLE=all PORT=3851 PUBLIC_URL=http://127.0.0.1:3851
export DATABASE_URL=postgresql://postgres:drill@127.0.0.1:55432/fastploy
export FP_AGENT_GATEWAY_BINARY=$work/gateway FP_GATEWAY_LISTEN_ADDRESS=127.0.0.1:3850
export FP_AGENT_GATEWAY_KEY=$(openssl rand -hex 32) FP_ENCRYPTION_KEY=$(openssl rand -hex 32)
export BETTER_AUTH_SECRET=$(openssl rand -hex 32)
export FP_PLATFORM_DOMAIN=$domain FP_CLOUDFLARE_ZONE_ID=$(openssl rand -hex 16) FP_CLOUDFLARE_DNS_API_TOKEN_FILE=$work/cf-token
export FP_ACME_DIRECTORY_URL=http://127.0.0.1:1/directory
export FP_RELEASE_MANIFEST_FILE=$work/release/release.json FP_AGENT_BINARY_DIR=$work/release/artifacts
export FP_STORAGE_ROOT=$work/storage FP_SEED_DEVELOPMENT_ACCOUNT=false FP_ZEELI_VAULT_URL=http://127.0.0.1:1
EOF
  chmod 600 "$work/env.sh"
  (cd "$root" && source "$work/env.sh" && yarn prisma migrate deploy >/dev/null &&
    nohup node_modules/.bin/tsx --env-file=.env.development src/main.ts >"$work/cp.log" 2>&1 &)
  until curl -sf -o /dev/null http://127.0.0.1:3850/install.sh; do sleep 2; done
}

# tunnel NAME HOST PORT: a reverse tunnel that puts the gateway at HOST's 127.0.0.1:PORT, kept by this machine.
tunnel() {
  nohup ssh -o StrictHostKeyChecking=accept-new -o ProxyCommand="tailscale nc %h %p" -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=10 -R "$3:127.0.0.1:3850" "root@$2" \
    >"$work/tunnel-$1.log" 2>&1 &
  echo $! >"$work/tunnel-$1.pid"
}

on_a() { ssh_to "root@$(cat "$work/a")" "$1"; }
on_b() { ssh_to "root@$(cat "$work/bed")" "incus exec $guest -- sh -c \"$1\""; }

# install_on ON: the drill Agent's install with a new setup code, on the Server `ON` (on_a or on_b) runs commands on.
install_on() {
  local code
  code="$(cp_tool setup-code "$(cat "$work/compute")")"
  $1 "FASTPLOY_SETUP_CODE=$code FASTPLOY_AGENTS_HOST=agents.$domain /root/fastploy-agent-drill install --agents-url http://127.0.0.1:3850 2>&1 | grep -v 'not shown' | tail -4"
}

up() {
  local a="$1" bed="$2"
  mkdir -p "$work"
  echo "$a" >"$work/a" && echo "$bed" >"$work/bed"
  [ -z "$(ssh_to "root@$a" 'ls /var/lib/fastploy /root/dr-runtime 2>/dev/null; pgrep -x fastploy-agent; systemctl list-units --no-legend "dr-*"')" ] ||
    fail "$a is not bare, or another drill runs on it"
  [ -z "$(ssh_to "root@$bed" 'pgrep -f "[R]unner.Worker"; incus list -c n -f csv | grep -x '"$guest"'' || true)" ] ||
    fail "a CI job runs on $bed, or $guest exists"
  build
  control_plane
  cp_tool compute "$label" >"$work/compute"

  log "installing $a"
  tunnel a "$a" 3850
  ssh_to "root@$a" 'mkdir -p /root/dr-traffic'
  scp -q -o ProxyCommand="tailscale nc %h %p" "$work/release/artifacts/fastploy-agent-linux-amd64" "root@$a:/root/fastploy-agent-drill"
  on_a 'chmod +x /root/fastploy-agent-drill'
  install_on on_a
  local public
  public="$(ssh_to "root@$a" 'curl -fsS -4 --max-time 10 https://1.1.1.1/cdn-cgi/trace' | sed -n 's/^ip=//p' | tr -d '\r')"
  echo "$public" >"$work/public"
  sql "update \"ComputeNode\" set \"observedPublicIpv4\"='$public', \"reachabilityCheckedAt\"=null where name='$a'" >/dev/null
  until [ "$(sql "select reachability from \"ComputeNode\" where name='$a'")" = PUBLIC ]; do sleep 5; done
  pass "$a is installed and reachable at $public"

  log "installing $guest on $bed behind br-nat-a"
  COPYFILE_DISABLE=1 tar -C "$here" -czf - guest.mjs host.mjs net.mjs |
    ssh_to "root@$bed" 'rm -rf /root/dr-traffic-tools && mkdir -p /root/dr-traffic-tools && tar -C /root/dr-traffic-tools -xzf - 2>/dev/null'
  ssh_to "root@$bed" "/opt/fastploy-drill/node/bin/node /root/dr-traffic-tools/guest.mjs create $guest --bridge br-nat-a \
    --root-size 60GiB --memory 5GiB --job dr-traffic" | tail -1
  tunnel b "$bed" 3852
  scp -q -o ProxyCommand="tailscale nc %h %p" "$work/release/artifacts/fastploy-agent-linux-amd64" "root@$bed:/root/dr-traffic-agent"
  ssh_to "root@$bed" "command -v socat >/dev/null || apt-get install -y -qq socat >/dev/null 2>&1
    systemd-run --unit dr-traffic-relay socat TCP-LISTEN:3852,bind=192.168.50.1,fork,reuseaddr TCP:127.0.0.1:3852 >/dev/null 2>&1
    incus exec $guest -- sh -c '(apt-get update -qq && apt-get install -y -qq socat curl) >/dev/null 2>&1'
    incus exec $guest -- systemd-run --unit dr-traffic-relay socat TCP-LISTEN:3850,bind=127.0.0.1,fork,reuseaddr TCP:192.168.50.1:3852 >/dev/null 2>&1
    incus file push -q --mode 0755 /root/dr-traffic-agent $guest/root/fastploy-agent-drill"
  install_on on_b
  until [ "$(sql "select count(*) from \"ComputeNode\" where status='ACTIVE' and 'workloads' = any(capabilities) and 'proxy' = any(capabilities)")" = 2 ]; do sleep 5; done
  pass "both Servers are ACTIVE and take workloads, network and proxy documents"
}

certificates() {
  local names="*.$label.$domain"
  (cd "$work" && openssl ecparam -name prime256v1 -genkey -noout -out ca.key &&
    openssl req -x509 -new -sha256 -key ca.key -out ca.pem -days 30 -subj "/CN=Fastploy DR-27 drill CA" &&
    openssl ecparam -name prime256v1 -genkey -noout -out leaf.key &&
    openssl req -new -key leaf.key -out leaf.csr -subj "/CN=$names" &&
    printf 'subjectAltName=DNS:%s\nextendedKeyUsage=serverAuth\n' "$names" >ext.cnf &&
    openssl x509 -req -sha256 -in leaf.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out leaf.pem -days 30 \
      -extfile ext.cnf 2>/dev/null && cat leaf.pem ca.pem >chain.pem)
}

# serves: the App answers over HTTPS through A's proxy with the drill CA's certificate.
serves() {
  local answer
  answer="$(curl -sS --max-time 5 --cacert "$work/ca.pem" --resolve "$(cat "$work/hostname"):443:$(cat "$work/public")" \
    "https://$(cat "$work/hostname")/" 2>/dev/null || true)"
  [[ "$answer" == *'Request served by'* ]]
}

run() {
  if [ ! -f "$work/app" ]; then
    certificates
    cp_tool app "$(cat "$work/compute")" "$image" 8080 "$work/chain.pem" "$work/leaf.key" >"$work/app.out"
    cut -d' ' -f1 "$work/app.out" >"$work/app" && cut -d' ' -f2 "$work/app.out" >"$work/hostname"
    cp_tool deploy "$(cat "$work/app")" | tee "$work/deploy-0.json"
  fi
  local tries=0
  until serves; do
    tries=$((tries + 1))
    [ $tries -lt 60 ] || fail "the App does not answer over HTTPS through $(cat "$work/a")"
    sleep 5
  done
  pass "https://$(cat "$work/hostname") answers through $(cat "$work/a")'s proxy, from Replicas on both Servers"

  log "$rate requests per second and 20 WebSockets from $(cat "$work/bed") during $deploys deploys"
  scp -q -o ProxyCommand="tailscale nc %h %p" "$work/dr-load-linux" "$work/ca.pem" "root@$(cat "$work/bed"):/root/dr-traffic-tools/"
  ssh_to "root@$(cat "$work/bed")" "cd /root/dr-traffic-tools && (./dr-load-linux -url https://$(cat "$work/hostname")/ \
    -connect $(cat "$work/public"):443 -ca ca.pem -rate $rate -websockets 20 >load.json 2>load.err & echo \$! >load.pid)"
  sleep 10
  : >"$work/deploys.jsonl"
  for n in $(seq 1 "$deploys"); do
    log "deploy $n of $deploys"
    cp_tool deploy "$(cat "$work/app")" | tee -a "$work/deploys.jsonl"
  done
  sleep 15
  ssh_to "root@$(cat "$work/bed")" 'cd /root/dr-traffic-tools && kill -TERM $(cat load.pid) && while kill -0 $(cat load.pid) 2>/dev/null; do sleep 1; done; cat load.json' >"$work/load.json"
  local status=0
  node "$here/dr-traffic-check.mjs" "$work/load.json" "$work/deploys.jsonl" >"$work/result.json" || status=$?
  cat "$work/result.json"
  [ $status -eq 0 ] || fail "DR-27 failed: $(node -p "require('$work/result.json').problems.join('; ')")"
  pass "DR-27: no request failed during $deploys deploys, and every WebSocket closed after its drain time"
}

down() {
  log "removing the drill"
  local a bed
  a="$(cat "$work/a" 2>/dev/null || true)"
  bed="$(cat "$work/bed" 2>/dev/null || true)"
  if [ -n "$a" ]; then
    ssh_to "root@$a" '/usr/local/bin/fastploy-agent uninstall --erase-data 2>&1 | tail -2; rm -rf /root/dr-traffic /root/fastploy-agent-drill' || true
  fi
  if [ -n "$bed" ]; then
    ssh_to "root@$bed" "systemctl stop dr-traffic-relay 2>/dev/null; systemctl reset-failed dr-traffic-relay 2>/dev/null; /opt/fastploy-drill/node/bin/node /root/dr-traffic-tools/guest.mjs destroy $guest >/dev/null 2>&1; rm -rf /root/dr-traffic-tools /root/dr-traffic-agent" || true
  fi
  for pid in "$work"/tunnel-*.pid; do [ -f "$pid" ] && kill "$(cat "$pid")" 2>/dev/null || true; done
  pkill -f "tsx --env-file=.env.development src/main.ts" || true
  pkill -f "$work/gateway" || true
  docker rm -f dr-traffic-pg >/dev/null 2>&1 || true
}

case "${1:-}" in
up) up "${2:?usage: dr-traffic.sh up <public server> <test bed>}" "${3:?usage: dr-traffic.sh up <public server> <test bed>}" ;;
run) run ;;
down) down ;;
*) fail "usage: dr-traffic.sh up <public server> <test bed> | run | down" ;;
esac
