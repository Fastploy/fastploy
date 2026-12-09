#!/usr/bin/env bash
# The container network's drill on two Servers in different networks, under real systemd:
#
#   tools/drills/dr-network.sh <public server> <test bed>
#
# Server A is <public server>, a bare Server with a public address. Server B is a drill guest on <test bed>
# (tools/drills/guest.mjs) behind br-nat-a's NAT, so it reaches A over the internet and A never reaches it first. Each
# gets the firewall, Fastploy's containerd from a signed Server bundle with install step 8's code (as
# tools/drills/dr-runtime.sh does), wg0 from a mesh document that gives it its
# container subnet (A 10.42.0.0/23, B 10.42.2.0/23) and routes the other's, the firewall's container network from the
# same document, and `fastploy-agent run` as a transient unit with the runtime drill's stand-in control plane
# (agent/internal/runtime/testdata/runtime-drill), which sends it nginx and a busybox tool. Then it checks: each
# container's address is in its Server's subnet and in the containers stream; each tool fetches the other Server's
# nginx, whose access log shows the tool's own address; 8 MiB cross intact (the MTU and the MSS clamp); eth0's MTU is
# 1,280; each tool reaches the internet as its Server's public address (masquerade); a crashed container comes back
# with its address; on A, Docker's DOCKER-USER chain gets Fastploy's accepts, again after Docker restarts and after
# they are flushed, Fastploy's containers still reach B and the internet, and a Docker container cannot reach them;
# nothing is written under /etc/cni. Then the private names and addresses: each container's resolv.conf
# names its Server's resolver; web resolves to its private address on both Servers, a preview's name does not and other
# names are forwarded; the address spreads over nginx on both Servers keeping the client's address and answers a
# process on the Server; an endpoint removed leaves the table; with A's control plane stopped and its Agent restarted,
# web still resolves and answers. Isolation: a preview's nginx and tool beside production's on both
# Servers refuse each other both ways, on one Server and across wg0, and DENY_ALL, INTERNET_ONLY and DENY_ALL outbound
# apply with the next document. Last, it removes everything it added, Docker included, and destroys the guest.
# Run it from a checkout with Go and Node; both machines are reached with `tailscale ssh root@<name>`. With
# DR_NETWORK_KEEP=1 a failed run leaves both Servers as they were for a look.
set -euo pipefail

a="${1:?usage: dr-network.sh <public server> <test bed>}"
bed="${2:?usage: dr-network.sh <public server> <test bed>}"
guest=dr-network-b
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$here/../.."
work="$(mktemp -d)"
log() { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }
pass() { log "PASS: $*"; }
onA() { timeout 900 tailscale ssh "root@$a" "$@"; }
onBed() { timeout 900 tailscale ssh "root@$bed" "$@"; }
# serverA and serverB run server.sh (below) on each Server with simple arguments.
serverA() { onA "bash /root/dr-runtime/server.sh $*"; }
serverB() { onBed "incus exec $guest -- bash /root/dr-runtime/server.sh $*"; }
# reaches SERVER TOOL URL: the tool on that Server fetches nginx's welcome page from URL.
reaches() { [[ "$("server$1" fetch "$2" "$3" 2>/dev/null || true)" == *'Welcome to nginx'* ]]; }

[ "$(onA 'uname -m' | tr -d '\r')" = x86_64 ] || fail "$a is not amd64"
# The stand-in keeps its files in /root/dr-runtime, so its presence means another runtime drill runs.
[ -z "$(onA 'ls /root/dr-runtime /var/lib/fastploy /usr/local/lib/fastploy/bin /etc/systemd/system/fastploy-containerd.service 2>/dev/null; pgrep -x fastploy-agent; systemctl list-units --no-legend "dr-*"')" ] ||
  fail "$a is not bare, or another drill runs on it"
onA 'command -v docker' >/dev/null && fail "$a runs Docker already; the drill installs and purges its own"
[ -z "$(onBed 'pgrep -f "[R]unner.Worker"' || true)" ] || fail "a CI job runs on $bed; retry once it is done"
[ -z "$(onBed "incus list -c n -f csv | grep -x $guest" || true)" ] || fail "$guest exists on $bed: another run?"

cleanup() {
  if [ $? -ne 0 ] && [ -n "${DR_NETWORK_KEEP:-}" ]; then
    log "kept both Servers for a look (DR_NETWORK_KEEP); run the drill's cleanup by hand"
    return
  fi
  log "cleaning up"
  serverA down 2>&1 | tail -3 || true
  onBed "/opt/fastploy-drill/node/bin/node /root/dr-network-tools/guest.mjs destroy $guest" >/dev/null 2>&1 || true
  onBed 'rm -rf /root/dr-network-tools' || true
  rm -rf "$work"
}
trap cleanup EXIT

log "building the Agent, fastploy-proxy, fastploy-init and the stand-in control plane for linux/amd64, with a release key"
mkdir -p "$work/pkg/mesh" "$work/pkg/bin"
node "$root/tools/server-bundle.mjs" runtime "$work/pkg/bin" >/dev/null
(cd "$root/agent" && go run ./internal/runtime/testdata/runtime-drill key "$work/pkg/release.key") >"$work/public.key"
export GOOS=linux GOARCH=amd64 CGO_ENABLED=0 GOWORK=off
(cd "$root/agent" && go build -trimpath -o "$work/pkg/drill" ./internal/runtime/testdata/runtime-drill &&
  go build -trimpath -ldflags "-s -w -X main.version=0.1.0 -X github.com/fastploy/fastploy/agent/internal/release.drillPublicKey=$(cat "$work/public.key")" \
    -o "$work/pkg/fastploy-agent" ./cmd/fastploy-agent)
(cd "$root/proxy" && go build -trimpath -ldflags "-s -w" -o "$work/pkg/bin/fastploy-proxy" ./cmd/fastploy-proxy)
(cd "$root/agent" && go build -trimpath -ldflags "-s -w" -o "$work/pkg/bin/fastploy-init" ./cmd/fastploy-init)
unset GOOS GOARCH CGO_ENABLED GOWORK
cp "$root/agent/internal/runtime/testdata/runtime-drill/workloads.json" "$work/pkg/workloads.json"
cp -R "$work/pkg" "$work/a" && mv "$work/pkg" "$work/b"
echo a >"$work/a/name" && echo b >"$work/b/name"

# The mesh documents: B dials A's public address and keeps its NAT open; A learns B's endpoint from its handshake.
public="$(onA "ip -4 -o route get 1.1.1.1 | grep -o 'src [0-9.]*' | cut -d' ' -f2" | tr -d '\r')"
node - "$work" "$public" <<'NODE'
const crypto = require("node:crypto");
const fs = require("node:fs");
const [work, publicAddress] = process.argv.slice(2);
const pair = () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
  const raw = (key, field) => Buffer.from(key.export({ format: "jwk" })[field], "base64url").toString("base64");
  return { private: raw(privateKey, "d"), public: raw(publicKey, "x") };
};
const servers = {
  a: { keys: pair(), mesh: "10.192.37.1", subnet: "10.42.0.0/23" },
  b: { keys: pair(), mesh: "10.192.37.2", subnet: "10.42.2.0/23" },
};
const peer = (name, endpoint, keepalive) => ({
  server: `srv-${name}`, publicKey: servers[name].keys.public, path: "DIRECT", endpoint, previousEndpoint: null,
  revertAfter: null, via: null, probe: false, allowedIps: [`${servers[name].mesh}/32`, servers[name].subnet], keepalive,
});
const peers = { a: [peer("b", null, null)], b: [peer("a", `${publicAddress}:51820`, 25)] };
for (const [name, server] of Object.entries(servers)) {
  const document = {
    self: { address: `${server.mesh}/24`, listenPort: 51820, containerSubnet: server.subnet, forward: [] },
    peers: peers[name],
  };
  fs.writeFileSync(`${work}/${name}/mesh/wg.key`, `${server.keys.private}\n`, { mode: 0o600 });
  fs.writeFileSync(`${work}/${name}/mesh/state.json`, JSON.stringify({ revision: "dr-network", document }));
  const workloads = JSON.parse(fs.readFileSync(`${work}/${name}/workloads.json`, "utf8"));
  for (const replica of workloads.replicas) replica.id = replica.id === "r-web1" ? `r-web-${name}` : `r-tool-${name}`;
  fs.writeFileSync(`${work}/${name}/workloads.json`, JSON.stringify(workloads));
}
NODE

# server.sh is each Server's side: up, the checks' commands, and down.
cat >"$work/a/server.sh" <<'SERVER'
#!/usr/bin/env bash
set -euo pipefail
cd /root/dr-runtime
name="$(cat name)"
drill=/root/dr-runtime/drill
log() { printf '[%s %s] %s\n' "$(date -u +%H:%M:%SZ)" "$name" "$*" >&2; }
fail() { log "FAIL: $*"; exit 1; }
containers() { $drill get v1/runtime/containers; }
field() { containers | node -e 'const s=JSON.parse(require("fs").readFileSync(0,"utf8"));const c=s.containers.find(c=>c.id===process.argv[1]);console.log(c?JSON.stringify(c[process.argv[2]]):"null")' "$1" "$2"; }
wait_for() { local what="$1" check="$2"; for _ in $(seq 180); do if eval "$check"; then return 0; fi; sleep 1; done; containers >&2; fail "$what"; }
# outcome ID: the final state and message of work item ID, once there is one.
outcome() { curl -fsS http://127.0.0.1:3899/state | node -e 'const s=JSON.parse(require("fs").readFileSync(0,"utf8"));const r=s.results.filter(r=>r.workId===process.argv[1]&&r.state!=="RUNNING").pop();console.log(r?r.state+": "+(r.output??r.error):"")' "$1"; }
in_c() { local id="$1"; shift; $drill exec "$id" env-prod "$@" </dev/null; }
echo_ip() { getent ahostsv4 ifconfig.me | awk 'NR==1 {print $1}'; }
case "$1" in
up)
  command -v node >/dev/null && command -v curl >/dev/null && command -v nft >/dev/null || {
    apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs curl nftables >/dev/null 2>&1
  }
  install -m 0755 fastploy-agent /usr/local/bin/fastploy-agent
  # Install step 4 turns forwarding on; the drill skips the steps before the firewall, so it does the same.
  sysctl -n net.ipv4.ip_forward >ip_forward.before
  sysctl -qw net.ipv4.ip_forward=1
  fastploy-agent firewall install
  install -d -m 0700 /var/lib/fastploy/mesh
  install -m 0600 mesh/wg.key mesh/state.json /var/lib/fastploy/mesh/
  fastploy-agent boot mesh
  node -p 'JSON.stringify({containerSubnet: require("./mesh/state.json").document.self.containerSubnet})' |
    fastploy-agent --mesh-network
  $drill identity /root/dr-runtime/identity >/dev/null
  systemd-run -q --unit dr-network-cp --collect $drill serve
  systemd-run -q --unit dr-network-agent --collect -E FASTPLOY_IDENTITY_DIR=/root/dr-runtime/identity \
    -E FASTPLOY_JOURNAL_DIR=/root/dr-runtime/journal -E FASTPLOY_AGENTS_HOST=agents.drill.test /usr/local/bin/fastploy-agent run
  wait_for "the Agent's session" '[[ "$(curl -fsS http://127.0.0.1:3899/state 2>/dev/null)" == *\"sessions\":[1-9]* ]]'
  work="$($drill bundle 0.0.1 "$(date -u -d '-1 hour' +%FT%TZ)" /root/dr-runtime/bin | node -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).id')"
  wait_for "bundle.apply's result" '[ -n "$(outcome "$work")" ]'
  [[ "$(outcome "$work")" == SUCCEEDED:* ]] || fail "bundle.apply: $(outcome "$work")"
  $drill install-runtime
  systemctl is-active --quiet fastploy-containerd || fail "fastploy-containerd is not active"
  $drill workloads workloads.json >/dev/null
  wait_for "nginx and the tool are ready" '[ "$(field r-web-$name ready)" = true ] && [ "$(field r-tool-$name ready)" = true ]'
  log "up: fp0 holds $(ip -4 -o addr show fp0 | awk '{print $4}' | paste -sd' ' -)"
  ;;
address) field "$2" address | tr -d '"' ;;
restarts) field "$2" restarts ;;
fetch) in_c "$2" wget -T 10 -qO- "$3" ;;
access) $drill get "v1/runtime/containers/$2/logs?environment=env-prod&tail=50" | grep -o '"log":"[0-9.]* - ' | cut -d'"' -f4 | cut -d' ' -f1 ;;
make-big) in_c "$2" sh -c 'head -c 8388608 /dev/urandom >/usr/share/nginx/html/big && md5sum </usr/share/nginx/html/big' | cut -d' ' -f1 ;;
fetch-big) in_c "$2" sh -c "wget -T 30 -qO- $3 | md5sum" | cut -d' ' -f1 ;;
mtu) in_c "$2" cat /sys/class/net/eth0/mtu ;;
egress)
  ip="$(echo_ip)"
  echo "$(in_c "$2" wget -T 10 -qO- --header 'Host: ifconfig.me' "http://$ip/ip") $(curl -4 -fsS --max-time 10 -H 'Host: ifconfig.me' "http://$ip/ip")"
  ;;
crash)
  id="$2"
  in_c "$id" touch /tmp/crash
  wait_for "the tool restarts" '[ "$(field "$id" restarts)" = 1 ] && [ "$(field "$id" phase)" = "\"RUNNING\"" ]'
  ;;
cni) find /etc/cni /opt/cni -type f 2>/dev/null | head -5 ;;
net)
  cat >net.json
  work="$($drill net net.json | node -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).id')"
  wait_for "net.config's result" '[ -n "$(outcome "$work")" ]'
  [[ "$(outcome "$work")" == SUCCEEDED:* ]] || fail "net.config: $(outcome "$work")"
  ;;
# fetch-in ENVIRONMENT ID URL: as fetch, from a container of another Environment, in at most 5 seconds.
fetch-in) $drill exec "$3" "$2" wget -T 5 -qO- "$4" </dev/null ;;
# previews: a preview's nginx and tool beside production's, the same images in env-pr-42.
previews)
  node -e '
    const fs = require("fs");
    const w = JSON.parse(fs.readFileSync("workloads.json", "utf8"));
    const copy = (r, id, app) => ({ ...r, id, app, environment: "env-pr-42", priority: "PREVIEW" });
    const [web, tool] = [w.replicas.find((r) => r.app === "app-web"), w.replicas.find((r) => r.app !== "app-web")];
    w.replicas.push(copy(web, "r-prweb-" + process.argv[1], "app-prweb"), copy(tool, "r-prtool-" + process.argv[1], "app-prtool"));
    fs.writeFileSync("previews.json", JSON.stringify(w));
  ' "$name"
  $drill workloads previews.json >/dev/null
  wait_for "the previews are ready" '[ "$(field r-prweb-$name ready)" = true ] && [ "$(field r-prtool-$name ready)" = true ]'
  ;;
policy-table) nft list table ip fastploy_policy ;;
resolve) in_c "$2" nslookup "$3" 2>&1 | awk '/^Name:/ {found=1} found && /^Address/ {print $NF}' | head -1 ;;
resolv-conf) in_c "$2" cat /etc/resolv.conf | grep -v '^#' | paste -sd' ' - ;;
host-fetch) curl -fsS --max-time 10 "$2" ;;
vip-table) nft list table ip fastploy_vip ;;
# udp-echo ID PORT: a UDP echo in the container, in the background: busybox nc answers the first datagram's sender.
udp-echo) in_c "$2" setsid sh -c "nc -l -u -p $3 -e cat </dev/null >/dev/null 2>&1 &" ;;
# udp-peer ID PORT: the address the container's UDP socket on PORT answered, from its /proc/net/udp or, as busybox nc
# binds "::", /proc/net/udp6 with the address mapped to IPv6 (its last 32 bits, in the same byte order).
udp-peer)
  in_c "$2" sh -c "cat /proc/net/udp /proc/net/udp6 2>/dev/null; true" | node -e '
    const port = Number(process.argv[1]).toString(16).toUpperCase().padStart(4, "0");
    const line = require("fs").readFileSync(0, "utf8").split("\n").find((l) => l.trim().split(/\s+/)[1]?.endsWith(":" + port));
    const peer = (line?.trim().split(/\s+/)[2]?.split(":")[0] ?? "").slice(-8);
    console.log(/^[0-9A-F]{8}$/.test(peer) && peer !== "00000000" ? [3, 2, 1, 0].map((i) => parseInt(peer.slice(i * 2, i * 2 + 2), 16)).join(".") : "");
  ' "$3"
  ;;
# offline ID COMMAND...: a command in the container's namespaces, entered from the host, as with the control plane
# down nothing reaches the Agent's exec stream.
offline) pid="$(head -1 "/sys/fs/cgroup/fastploy/$2/cgroup.procs")"; shift 2; nsenter -t "$pid" -a "$@" ;;
cp-down)
  systemctl stop dr-network-cp
  systemctl restart dr-network-agent
  pid="$(head -1 /sys/fs/cgroup/fastploy/r-tool-$name/cgroup.procs)"
  wait_for "web resolving with the control plane down" \
    '[ "$(nsenter -t "$pid" -a nslookup web 2>&1 | awk "/^Name:/ {f=1} f && /^Address/ {print \$NF}" | head -1)" = 10.43.0.10 ]'
  ;;
docker-install)
  iptables-save >iptables.before && ip6tables-save >ip6tables.before
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq docker.io >/dev/null 2>&1
  systemctl is-active --quiet docker || fail "Docker is not active"
  ;;
docker-rules) iptables -w -S DOCKER-USER 2>/dev/null | grep -c 'comment fastploy' || true ;;
docker-flush) iptables -w -F DOCKER-USER ;;
docker-restart) systemctl restart docker ;;
docker-run) docker run --rm -q busybox@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec "${@:2}" 2>&1 ;;
down)
  systemctl stop dr-network-agent dr-network-cp 2>/dev/null || true
  $drill uninstall-runtime >/dev/null 2>&1 || true
  if [ -f iptables.before ]; then
    DEBIAN_FRONTEND=noninteractive apt-get purge -y -qq --autoremove docker.io >/dev/null 2>&1 || true
    rm -rf /var/lib/docker /etc/docker
    ip link del docker0 2>/dev/null || true
    for table in raw mangle nat filter; do
      grep -q "^\*$table" iptables.before || { iptables -w -t "$table" -F && iptables -w -t "$table" -X; } 2>/dev/null || true
      grep -q "^\*$table" ip6tables.before || { ip6tables -w -t "$table" -F && ip6tables -w -t "$table" -X; } 2>/dev/null || true
    done
    iptables-restore <iptables.before && ip6tables-restore <ip6tables.before
  fi
  [ -f ip_forward.before ] && sysctl -qw "net.ipv4.ip_forward=$(cat ip_forward.before)"
  nft delete table ip fastploy_vip 2>/dev/null || true
  nft delete table ip fastploy_policy 2>/dev/null || true
  rm -rf /run/fastploy
  ip link del wg0 2>/dev/null || true
  ip link del fp0 2>/dev/null || true
  for link in $(ip -o link | grep -o 'fpc[0-9a-f]\{12\}' | LC_ALL=C sort -u); do ip link del "$link" 2>/dev/null || true; done
  fastploy-agent firewall uninstall >/dev/null 2>&1 || true
  rm -rf /var/lib/fastploy /usr/local/bin/fastploy-agent /root/dr-runtime
  rmdir /etc/fastploy 2>/dev/null || true
  [ -z "$(ip -o link | grep -E 'wg0|fp0|fpc|docker0')" ] || fail "links outlived the cleanup"
  [ ! -e /usr/local/lib/fastploy ] && [ ! -e /sys/fs/cgroup/fastploy ] && [ ! -e /run/fastploy ] || fail "the runtime outlived the uninstall"
  log "the Server is bare again"
  ;;
*) fail "unknown command $1" ;;
esac
SERVER
cp "$work/a/server.sh" "$work/b/server.sh"

log "creating $guest on $bed behind br-nat-a"
COPYFILE_DISABLE=1 tar -C "$here" -czf - guest.mjs host.mjs net.mjs | onBed 'rm -rf /root/dr-network-tools && mkdir -p /root/dr-network-tools && tar -C /root/dr-network-tools -xzf -'
onBed "/opt/fastploy-drill/node/bin/node /root/dr-network-tools/guest.mjs create $guest --bridge br-nat-a --job dr-network" |
  tail -1
COPYFILE_DISABLE=1 tar -C "$work/a" -czf - . | onA 'rm -rf /root/dr-runtime && mkdir -p /root/dr-runtime && tar -C /root/dr-runtime -xzf - 2>/dev/null'
COPYFILE_DISABLE=1 tar -C "$work/b" -czf - . | onBed "incus exec $guest -- sh -c 'mkdir -p /root/dr-runtime && tar -C /root/dr-runtime -xzf - 2>/dev/null'"

log "bringing up both Servers"
serverA up >"$work/a.log" 2>&1 &
upA=$!
serverB up >"$work/b.log" 2>&1 &
upB=$!
wait "$upA" || { tail -20 "$work/a.log"; fail "Server A did not come up"; }
wait "$upB" || { tail -20 "$work/b.log"; fail "Server B did not come up"; }
tail -1 "$work/a.log" && tail -1 "$work/b.log"

webA="$(serverA address r-web-a | tr -d '\r')" toolA="$(serverA address r-tool-a | tr -d '\r')"
webB="$(serverB address r-web-b | tr -d '\r')" toolB="$(serverB address r-tool-b | tr -d '\r')"
[[ "$webA" == 10.42.[01].* && "$toolA" == 10.42.[01].* && "$webB" == 10.42.[23].* && "$toolB" == 10.42.[23].* ]] ||
  fail "addresses: A $webA $toolA, B $webB $toolB"
pass "every container has an address in its Server's subnet, in the containers stream: A $webA $toolA, B $webB $toolB"

for _ in $(seq 30); do reaches B r-tool-b "http://$webA/" && break; sleep 1; done
reaches B r-tool-b "http://$webA/" || fail "B's tool does not reach A's nginx"
reaches A r-tool-a "http://$webB/" || fail "A's tool does not reach B's nginx"
seenA="$(serverA access r-web-a | tr -d '\r' | LC_ALL=C sort -u | paste -sd' ' -)" seenB="$(serverB access r-web-b | tr -d '\r' | LC_ALL=C sort -u | paste -sd' ' -)"
[[ " $seenA " == *" $toolB "* && " $seenB " == *" $toolA "* ]] || fail "the access logs: A saw $seenA, B saw $seenB"
pass "containers on two Servers reach each other with their own source address: A's nginx saw $seenA, B's saw $seenB"

sum="$(serverB make-big r-web-b | tr -d '\r')"
[ "$(serverA fetch-big r-tool-a "http://$webB/big" | tr -d '\r')" = "$sum" ] || fail "8 MiB from B to A arrived damaged"
sum="$(serverA make-big r-web-a | tr -d '\r')"
[ "$(serverB fetch-big r-tool-b "http://$webA/big" | tr -d '\r')" = "$sum" ] || fail "8 MiB from A to B arrived damaged"
pass "8 MiB cross wg0 intact both ways (MD5 $sum)"
[ "$(serverA mtu r-tool-a | tr -d '\r')" = 1280 ] && [ "$(serverB mtu r-web-b | tr -d '\r')" = 1280 ] || fail "eth0's MTU"
pass "eth0's MTU is 1,280 in every container"

read -r seen host <<<"$(serverA egress r-tool-a | tr -d '\r')"
[ -n "$seen" ] && [ "$seen" = "$host" ] || fail "A's tool reached the internet as '$seen', A is '$host'"
pass "A's container reaches the internet as A's public address $seen (masquerade)"
read -r seen host <<<"$(serverB egress r-tool-b | tr -d '\r')"
[ -n "$seen" ] && [ "$seen" = "$host" ] || fail "B's tool reached the internet as '$seen', B is '$host'"
pass "B's container reaches the internet as its Server's address $seen, through two NATs (masquerade)"

serverB crash r-tool-b
[ "$(serverB address r-tool-b | tr -d '\r')" = "$toolB" ] || fail "the restarted tool lost $toolB"
pass "a crashed container comes back with its address $toolB (restarts $(serverB restarts r-tool-b | tr -d '\r'))"

# Private names and addresses: web's private address spreads over nginx on both Servers; a preview's
# name stays out of production's containers.
# The document's isolation: every container with its App and Environment, each App's Traffic rules (RULES
# overrides them, as "app-web": {"inbound": "DENY_ALL"}), and both Servers' gateways.
net() {
  node - "$1" "${RULES:-"{}"}" "$webA:app-web:env-prod" "$toolA:app-ticker:env-prod" "$webB:app-web:env-prod" \
    "$toolB:app-ticker:env-prod" ${PREVIEWS:-} <<'NODE'
const [endpoints, rules, ...containers] = process.argv.slice(2);
const overrides = JSON.parse(rules);
const members = containers.map((entry) => entry.split(":")).map(([address, app, environment]) => ({ address, app, environment, role: "APP" }));
const apps = [...new Map(members.map((m) => [m.app, m.environment]))].map(([app, environment]) => ({
  app, environment, inbound: "ALLOW_ALL", outbound: "ALLOW_ALL", peers: null, ports: [], proxyPorts: [], pooler: null,
  ...overrides[app],
}));
console.log(JSON.stringify({
  addresses: [
    { address: "10.43.0.10", app: "app-web", environment: "env-prod", names: ["svc-app-web", "web"], endpoints: JSON.parse(`[${endpoints}]`) },
    { address: "10.43.0.11", app: "app-pr", environment: "env-pr-42", names: ["preview-only", "svc-app-pr"], endpoints: [process.env.WEB_B] },
    ...JSON.parse(process.env.EXTRA_ADDRESSES || "[]"),
  ],
  isolation: { apps, members, hosts: ["10.42.0.1", "10.42.2.1"], registry: [] },
  ports: JSON.parse(process.env.PORTS || "[]"),
  servers: [],
  moved: [],
}));
NODE
}
sendNet() {
  net "$1" | onA "cat >/root/dr-runtime/net.in && bash /root/dr-runtime/server.sh net </root/dr-runtime/net.in"
  net "$1" | onBed "incus exec $guest -- sh -c 'cat >/root/dr-runtime/net.in && bash /root/dr-runtime/server.sh net </root/dr-runtime/net.in'"
}
export WEB_B="$webB"
log "sending both Servers the network document"
sendNet "\"$webA\", \"$webB\""
for server in A:a B:b; do
  conf="$("server${server%:*}" resolv-conf "r-tool-${server#*:}" | tr -d '\r')"
  [[ "$conf" == "nameserver 10.42."*".1 options ndots:1"* ]] || fail "$server's tool's resolv.conf: $conf"
done
pass "each container's resolv.conf names its Server's resolver: $conf"
[ "$(serverA resolve r-tool-a web | tr -d '\r')" = 10.43.0.10 ] && [ "$(serverB resolve r-tool-b svc-app-web | tr -d '\r')" = 10.43.0.10 ] ||
  fail "web does not resolve to its private address"
[ -z "$(serverA resolve r-tool-a preview-only | tr -d '\r')" ] || fail "production's container resolves the preview's name"
[ -n "$(serverB resolve r-tool-b example.com | tr -d '\r')" ] || fail "B's resolver does not forward example.com"
pass "web and svc-app-web resolve to 10.43.0.10 on both Servers, the preview's name does not (NXDOMAIN), example.com is forwarded"
reaches A r-tool-a "http://web/" || fail "A's tool does not reach http://web/"
for _ in $(seq 24); do serverA fetch r-tool-a "http://10.43.0.10/" >/dev/null 2>&1 || true; done
seenA="$(serverA access r-web-a | tr -d '\r' | LC_ALL=C sort -u | paste -sd' ' -)" seenB="$(serverB access r-web-b | tr -d '\r' | LC_ALL=C sort -u | paste -sd' ' -)"
[[ " $seenA " == *" $toolA "* && " $seenB " == *" $toolA "* ]] || fail "the private address did not spread: A saw $seenA, B saw $seenB"
pass "A's tool reaches http://web/, and 10.43.0.10 spreads over nginx on A and on B, keeping the tool's address $toolA"
[[ "$(serverB host-fetch http://10.43.0.10/ | tr -d '\r')" == *'Welcome to nginx'* ]] || fail "B's host does not reach 10.43.0.10"
pass "a process on Server B reaches the private address too"
sendNet "\"$webB\""
[[ "$(serverA vip-table | tr -d '\r')" != *"dnat to $webA"* ]] || fail "A still translates to the removed endpoint $webA"
for _ in $(seq 5); do reaches A r-tool-a "http://web/" || fail "web after $webA left"; done
pass "with $webA removed, A translates only to $webB and http://web/ keeps answering"

# TCP and UDP ports: a public UDP port on A that keeps the client's address reaches A's tool only, whose echo
# answers the test bed from the outside and sees the test bed's own address.
log "publishing UDP 17000 on A, kept-address, to the tool's port 7000"
serverA udp-echo r-tool-a 7000
export EXTRA_ADDRESSES="[{\"address\": \"10.43.0.12\", \"app\": \"app-ticker\", \"environment\": \"env-prod\", \"names\": [\"ticker\"], \"endpoints\": [\"$toolA\", \"$toolB\"]}]"
export PORTS='[{"port": 17000, "protocol": "UDP", "address": "10.43.0.12", "target": 7000, "keepClientAddress": true}]'
RULES='{"app-ticker": {"ports": [{"port": 7000, "protocol": "UDP"}]}}' sendNet "\"$webB\""
bedAddress="$(onBed "ip -4 -o route get 1.1.1.1 | grep -o 'src [0-9.]*' | cut -d' ' -f2" | tr -d '\r')"
echoed=""
for _ in $(seq 10); do
  echoed="$(onBed "printf 'ping\\n' | timeout 5 nc -u -w 2 $public 17000" 2>/dev/null | tr -d '\r' || true)"
  [ "$echoed" = ping ] && break
  sleep 1
done
[ "$echoed" = ping ] || fail "the UDP echo on A's public port 17000 did not answer the test bed: '$echoed'"
peer="$(serverA udp-peer r-tool-a 7000 | tr -d '\r')"
[ -n "$peer" ] && [ "$peer" = "$bedAddress" ] || { serverA offline r-tool-a cat /proc/net/udp /proc/net/udp6 || true; fail "the echo saw '$peer', the test bed is $bedAddress"; }
pass "UDP 17000 on A answers from A's tool's echo, which saw the test bed's own address $peer (the client's address kept)"
unset EXTRA_ADDRESSES PORTS
sendNet "\"$webB\""

# Isolation and Traffic rules: a preview beside production on both Servers; neither reaches the other,
# on the same Server or across wg0, either way; a rule changed applies within one document.
log "starting a preview's nginx and tool on both Servers"
serverA previews && serverB previews
prwebA="$(serverA address r-prweb-a | tr -d '\r')" prtoolA="$(serverA address r-prtool-a | tr -d '\r')"
prwebB="$(serverB address r-prweb-b | tr -d '\r')" prtoolB="$(serverB address r-prtool-b | tr -d '\r')"
PREVIEWS="$prwebA:app-prweb:env-pr-42 $prtoolA:app-prtool:env-pr-42 $prwebB:app-prweb:env-pr-42 $prtoolB:app-prtool:env-pr-42"
export PREVIEWS
sendNet "\"$webB\""
[[ "$(serverA policy-table | tr -d '\r')" == *"jump in_app-prweb"* ]] || fail "A's Traffic rules lack the preview"
# previewReaches SERVER TOOL URL: the preview's tool on that Server fetches nginx's welcome page.
previewReaches() { [[ "$("server$1" fetch-in env-pr-42 "$2" "$3" 2>/dev/null || true)" == *'Welcome to nginx'* ]]; }
refused() { [[ "$("server$1" fetch-in env-prod "$2" "$3" 2>/dev/null || true)" != *'Welcome to nginx'* ]]; }
for _ in $(seq 30); do previewReaches A r-prtool-a "http://$prwebB/" && break; sleep 1; done
previewReaches A r-prtool-a "http://$prwebB/" || fail "the preview's tool on A does not reach its nginx on B"
previewReaches B r-prtool-b "http://$prwebA/" || fail "the preview's tool on B does not reach its nginx on A"
reaches A r-tool-a "http://$webB/" || fail "production's tool on A no longer reaches its nginx on B"
pass "each Environment reaches itself on both Servers: the preview A<->B, production A->B"
! previewReaches A r-prtool-a "http://$webA/" || fail "a preview reached production on its own Server (A)"
! previewReaches B r-prtool-b "http://$webA/" || fail "a preview reached production across wg0 (B->A)"
! previewReaches A r-prtool-a "http://10.43.0.10/" || fail "a preview reached production's private address"
refused A r-tool-a "http://$prwebA/" || fail "production reached a preview on its own Server (A)"
refused A r-tool-a "http://$prwebB/" || fail "production reached a preview across wg0 (A->B)"
refused B r-tool-b "http://$prwebB/" || fail "production reached a preview on its own Server (B)"
pass "a preview and production refuse each other both ways, on the same Server and across wg0, and through a private address"
RULES='{"app-web": {"inbound": "DENY_ALL"}}' sendNet "\"$webB\""
refused A r-tool-a "http://$webB/" || fail "web's DENY_ALL admitted production's tool"
[[ "$(onA "curl -s -o /dev/null --max-time 5 -w '%{http_code}' http://$webA/" | tr -d '\r')" == 000 ]] ||
  fail "web's DENY_ALL admitted a process on the Server"
RULES='{"app-ticker": {"outbound": "INTERNET_ONLY"}}' sendNet "\"$webB\""
refused A r-tool-a "http://$webB/" || fail "the tool's INTERNET_ONLY reached its Environment"
read -r seen host <<<"$(serverA egress r-tool-a | tr -d '\r')"
[ -n "$seen" ] && [ "$seen" = "$host" ] || fail "the tool's INTERNET_ONLY does not reach the internet: '$seen'"
RULES='{"app-ticker": {"outbound": "DENY_ALL"}}' sendNet "\"$webB\""
[ -z "$(serverA resolve r-tool-a example.com | tr -d '\r')" ] || fail "the tool's DENY_ALL still resolves names"
sendNet "\"$webB\""
for _ in $(seq 10); do reaches A r-tool-a "http://$webB/" && break; sleep 1; done
reaches A r-tool-a "http://$webB/" || fail "back to ALLOW_ALL, the tool does not reach web"
pass "Traffic rules apply with the next document: DENY_ALL inbound refuses the Environment and the Server, INTERNET_ONLY outbound reaches the internet only, DENY_ALL outbound not even the resolver"

log "installing Docker on A"
serverA docker-install
for _ in $(seq 20); do [ "$(serverA docker-rules | tr -d '\r')" = 3 ] && break; sleep 1; done
[ "$(serverA docker-rules | tr -d '\r')" = 3 ] || fail "DOCKER-USER lacks Fastploy's accepts"
pass "Docker started: DOCKER-USER holds Fastploy's three accepts"
serverA docker-restart
for _ in $(seq 20); do [ "$(serverA docker-rules | tr -d '\r')" = 3 ] && break; sleep 1; done
[ "$(serverA docker-rules | tr -d '\r')" = 3 ] || fail "a Docker restart lost Fastploy's accepts"
# The Agent's next check (every 10 seconds) may come right after the flush, so only their return is checked.
start=$SECONDS
serverA docker-flush
for _ in $(seq 20); do [ "$(serverA docker-rules | tr -d '\r')" = 3 ] && break; sleep 1; done
[ "$(serverA docker-rules | tr -d '\r')" = 3 ] || fail "the flushed accepts did not come back"
pass "the accepts survive a Docker restart and come back $((SECONDS - start)) s after DOCKER-USER is flushed"
reaches A r-tool-a "http://$webB/" || fail "with Docker, A's tool does not reach B"
reaches B r-tool-b "http://$webA/" || fail "with Docker, B's tool does not reach A"
read -r seen host <<<"$(serverA egress r-tool-a | tr -d '\r')"
[ -n "$seen" ] && [ "$seen" = "$host" ] || fail "with Docker, A's tool reached the internet as '$seen'"
pass "with Docker's chains in FORWARD, Fastploy's containers still reach B and the internet"
out="$(serverA docker-run wget -T 5 -qO- "http://$webA/" | tr -d '\r' || true)"
[[ "$out" != *'Welcome to nginx'* ]] || fail "a Docker container reached Fastploy's nginx"
ip="$(onA "getent ahostsv4 ifconfig.me | awk 'NR==1 {print \$1}'" | tr -d '\r')"
out2="$(serverA docker-run wget -T 10 -qO- --header Host:ifconfig.me "http://$ip/ip" | tr -d '\r' || true)"
[ "$out2" = "$public" ] || fail "a Docker container does not reach the internet: $out2"
pass "a Docker container cannot reach Fastploy's nginx ($(echo "$out" | tail -1)) and still reaches the internet"

[ -z "$(serverA cni)$(serverB cni)" ] || fail "files under /etc/cni or /opt/cni"
pass "no CNI: nothing under /etc/cni or /opt/cni on either Server"

serverA cp-down
[[ "$(serverA offline r-tool-a wget -T 10 -qO- http://web/ | tr -d '\r')" == *'Welcome to nginx'* ]] ||
  fail "with the control plane down, A's tool does not reach http://web/"
pass "with A's control plane stopped and its Agent restarted, web resolves from the kept document and answers through B"
