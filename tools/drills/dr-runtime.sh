#!/usr/bin/env bash
# The runtime's drill on a bare test-bed Server, under real systemd:
#
#   tools/drills/dr-runtime.sh <server>
#
# It fetches the runtime's programs as the release does (`node tools/server-bundle.mjs runtime`: containerd, its runc
# shim and runc at the versions setup/server-bundle pins, each checked against its pinned SHA-256), builds the Agent as
# the release does (-trimpath -ldflags "-s -w", trusting the drill's release key) and the drill's stand-in control plane
# (agent/internal/runtime/testdata/runtime-drill: the real gateway in front of a small API) on the Server, installs the
# firewall, runs `fastploy-agent run` as a transient unit, and checks:
#
# - the Server bundle: bundle.apply through the session downloads the programs the signed release's bundle pins and
#   checks them with fastploy-proxy, install step 8's code puts exactly those three in place as fastploy-containerd,
#   and the Agent starts fastploy-proxy from the bundle once install step 10's unit is there;
# - the runtime: a workloads document's nginx with a TCP startup check and an HTTP readiness check, and a busybox
#   ticker, run and are ready; the ticker's logs; exec with its exit code; a crash (the ticker exits 3 once exec touched
#   /tmp/crash) restarts the container with its exit; an Agent restart and a containerd restart keep every container's
#   process; a newer bundle with another containerd upgrades it and keeps them too; a Replica dropped from the document
#   is stopped and removed;
# - report.runtime: events in order, each once, within one epoch, a container's changes within 250 ms as one
#   event, the removal, a heartbeat every 15 seconds, a forced 409 answered with a snapshot, and an Agent restart
#   resuming the journal's epoch at the next sequence;
# - logs, exec, forwards and archives: the previous run's log and a read since a time before the
#   restart, a forward to nginx's port 80 inside its network, another Environment refused, a tar.gz of nginx's html
#   read without exec, and an exec killed for memory with oomKilled in its exit frame;
# - the footprint: the disk the runtime's programs and /var/lib/fastploy (images excluded) take, and the resident
#   memory and CPU of fastploy-agent, its loggers, fastploy-containerd, the shims and fastploy-proxy over 60 seconds,
#   with no container and with the drill's two;
# - sealed bundles: fastploy-init comes from the bundle with the runtime's programs; Redis and PostgreSQL start
#   from a bundle fetched by hash with `$(NAME)` arguments expanded by fastploy-init, exec sees the variables, no plain
#   value lies on disk, and every App starts again after a reboot of the Server with the control plane stopped.
#
# Last, it removes everything it added. Run it from a checkout with Node; the Server is reached with
# `tailscale ssh root@<server>`.
set -euo pipefail

server="${1:?usage: dr-runtime.sh <server>}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
on() { timeout 900 tailscale ssh "root@$server" "$@"; }

[ "$(on 'uname -m' | tr -d '\r')" = x86_64 ] || { echo "$server is not amd64" >&2; exit 1; }
[ -z "$(on 'ls /var/lib/fastploy /usr/local/lib/fastploy/bin /etc/systemd/system/fastploy-containerd.service /etc/systemd/system/fastploy-proxy.service 2>/dev/null; pgrep -x fastploy-agent; systemctl list-units --no-legend "dr-*" 2>/dev/null')" ] ||
  { echo "$server is not bare, or another drill runs on it" >&2; exit 1; }
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
node "$here/../server-bundle.mjs" runtime "$work/bin"
COPYFILE_DISABLE=1 tar -czf - -C "$here/../.." agent proxy -C "$work" bin |
  on 'rm -rf /root/dr-runtime && mkdir -p /root/dr-runtime && tar -C /root/dr-runtime -xzf - 2>/dev/null'
# What every phase on the Server starts with: the checks' helpers. A phase is one SSH session; the Server reboots
# between two of them.
read -r -d '' helpers <<'HELPERS' || true
set -euo pipefail
cd /root/dr-runtime
log() { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }
pass() { log "PASS: $*"; }
drill=/root/dr-runtime/drill
export PATH=/usr/local/go/bin:$PATH
containers() { $drill get v1/runtime/containers; }
field() { containers | node -e 'const s=JSON.parse(require("fs").readFileSync(0,"utf8"));const c=s.containers.find(c=>c.id===process.argv[1]);console.log(c?JSON.stringify(c[process.argv[2]]):"null")' "$1" "$2"; }
wait_for() { local what="$1" check="$2"; for _ in $(seq 180); do if eval "$check"; then return 0; fi; sleep 1; done; containers; fail "$what"; }
# A container's first process: its cgroup is /sys/fs/cgroup/fastploy/<Replica>.
pid() { sort -n "/sys/fs/cgroup/fastploy/$1/cgroup.procs" 2>/dev/null | head -1; }
start_agent() {
  systemd-run --unit dr-runtime-agent --collect -E FASTPLOY_IDENTITY_DIR=/root/dr-runtime/identity \
    -E FASTPLOY_JOURNAL_DIR=/root/dr-runtime/journal -E FASTPLOY_AGENTS_HOST=agents.drill.test /usr/local/bin/fastploy-agent run
}
HELPERS
{ printf '%s\n' "$helpers"; cat <<'REMOTE'
if [ ! -x /usr/local/go/bin/go ]; then
  curl -fsSL "https://go.dev/dl/$(sed -n 's/^go //p' agent/go.mod).linux-amd64.tar.gz" | tar -C /usr/local -xzf -
fi
command -v node >/dev/null || { apt-get install -y -qq nodejs >/dev/null; }
export PATH=/usr/local/go/bin:$PATH CGO_ENABLED=0 GOWORK=off
# Builds before /run/fastploy/runc left their containers' runc state under a distribution containerd's directory.
rm -rf /run/containerd/runc/fastploy
log "building the stand-in control plane, and the Agent, fastploy-proxy and fastploy-init as the release builds them"
(cd agent && go build -trimpath -o /root/dr-runtime/drill ./internal/runtime/testdata/runtime-drill)
(cd proxy && go build -trimpath -ldflags "-s -w" -o /root/dr-runtime/bin/fastploy-proxy ./cmd/fastploy-proxy)
(cd agent && go build -trimpath -ldflags "-s -w" -o /root/dr-runtime/bin/fastploy-init ./cmd/fastploy-init)
public_key="$($drill key /root/dr-runtime/release.key)"
(cd agent && go build -trimpath \
  -ldflags "-s -w -X main.version=0.1.0 -X github.com/fastploy/fastploy/agent/internal/release.drillPublicKey=$public_key" \
  -o /usr/local/bin/fastploy-agent ./cmd/fastploy-agent)
fastploy-agent firewall install
$drill identity /root/dr-runtime/identity
systemd-run --unit dr-runtime-cp --collect $drill serve
sleep 1
start_agent
for _ in $(seq 60); do curl -fsS http://127.0.0.1:3899/state | grep '"sessions":[1-9]' >/dev/null && break; sleep 1; done
json() { node -e "const s=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log((()=>{$1})())"; }
# result ID: the final state and message of work item ID, once there is one.
result() {
  for _ in $(seq 240); do
    local final
    final="$(curl -fsS http://127.0.0.1:3899/state | json "const r=s.results.filter(r=>r.workId==='$1'&&r.state!=='RUNNING').pop();return r?r.state+': '+(r.output??r.error):''")"
    [ -n "$final" ] && { echo "$final"; return 0; }
    sleep 1
  done
  fail "work item $1 has no final result"
}
bundle() { $drill bundle "$1" "$2" "$3" | json 'return s.id'; }
sha() { sha256sum "$1" | cut -d' ' -f1; }

# The Server bundle.
outcome="$(result "$(bundle 0.0.1 "$(date -u -d '-1 hour' +%FT%TZ)" /root/dr-runtime/bin)")"
[ "$outcome" = "SUCCEEDED: Server bundle 0.1.0 installed." ] || fail "bundle.apply: $outcome"
for name in containerd containerd-shim-runc-v2 runc fastploy-proxy fastploy-init; do
  [ "$(sha /var/lib/fastploy/bundle/0.1.0/$name)" = "$(sha /root/dr-runtime/bin/$name)" ] || fail "the bundle's $name"
done
pass "bundle.apply downloaded and checked containerd, its shim, runc, fastploy-proxy and fastploy-init from the signed release into /var/lib/fastploy/bundle/0.1.0"
$drill install-runtime
systemctl is-active --quiet fastploy-containerd || fail "fastploy-containerd is not active"
[ "$(ls /usr/local/lib/fastploy/bin | tr '\n' ' ')" = "containerd containerd-shim-runc-v2 fastploy-init runc " ] ||
  fail "the runtime's programs are $(ls /usr/local/lib/fastploy/bin)"
pass "install step 8 runs fastploy-containerd from the bundle's programs, and puts only those and fastploy-init in place, on /run/fastploy/containerd.sock"
$drill install-proxy
wait_proxy() { for _ in $(seq 30); do systemctl is-active --quiet fastploy-proxy && return 0; sleep 1; done; return 1; }
wait_proxy && [ "$(sha /usr/local/lib/fastploy/bin/fastploy-proxy)" = "$(sha /root/dr-runtime/bin/fastploy-proxy)" ] ||
  fail "fastploy-proxy did not start from the bundle"
pass "install step 10's unit, and the Agent starts fastploy-proxy from the bundle it keeps"

# The footprint of each group of processes over 60 seconds: resident memory (the mean and the peak of 12 samples of
# their summed VmRSS) and CPU (user and system time over the 60 seconds, as a share of one CPU, of the processes there
# at both ends). containerd's shims and the Agent's loggers stay in fastploy-containerd.service's cgroup, the
# containers in /sys/fs/cgroup/fastploy.
in_unit() {
  local pid
  for pid in $(cat "/sys/fs/cgroup/system.slice/$1/cgroup.procs" 2>/dev/null); do
    [ "$(cat "/proc/$pid/comm" 2>/dev/null)" = "$2" ] && echo "$pid"
  done
  return 0
}
pids_of() {
  case "$1" in
    fastploy-agent) systemctl show --property MainPID --value dr-runtime-agent | grep -v '^0$' ;;
    loggers) in_unit fastploy-containerd.service fastploy-agent ;;
    fastploy-containerd) in_unit fastploy-containerd.service containerd ;;
    shims) in_unit fastploy-containerd.service containerd-shim ;;
    fastploy-proxy) pgrep -x fastploy-proxy ;;
  esac || true
}
ticks_of() { awk '{print $14+$15}' "/proc/$1/stat" 2>/dev/null || echo 0; }
rss_of() { awk '/^VmRSS/ {print $2}' "/proc/$1/status" 2>/dev/null || echo 0; }
footprint() {
  local groups="fastploy-agent loggers fastploy-containerd shims fastploy-proxy" group pid hz
  hz=$(getconf CLK_TCK)
  declare -A start sum peak count
  for group in $groups; do
    sum[$group]=0 peak[$group]=0 count[$group]=$(pids_of "$group" | wc -l)
    for pid in $(pids_of "$group"); do start[$pid]=$(ticks_of "$pid"); done
  done
  for _ in $(seq 12); do
    sleep 5
    for group in $groups; do
      local now=0
      for pid in $(pids_of "$group"); do now=$((now + $(rss_of "$pid"))); done
      sum[$group]=$((sum[$group] + now))
      [ "$now" -gt "${peak[$group]}" ] && peak[$group]=$now
    done
  done
  echo "| Process | Count | RSS mean (MiB) | RSS peak (MiB) | CPU (% of one CPU) |"
  echo "| --- | --- | --- | --- | --- |"
  for group in $groups; do
    local used=0
    for pid in $(pids_of "$group"); do [ -n "${start[$pid]:-}" ] && used=$((used + $(ticks_of "$pid") - start[$pid])); done
    awk -v g="$group" -v n="${count[$group]}" -v s="${sum[$group]}" -v p="${peak[$group]}" -v u="$used" -v hz="$hz" \
      'BEGIN { if (n == 0) { printf "| `%s` | 0 | - | - | - |\n", g; exit }
               printf "| `%s` | %d | %.1f | %.1f | %.2f |\n", g, n, s/12/1024, p/1024, u*100/hz/60 }'
  done
}
log "footprint with no container, over 60 seconds"
footprint | tee /root/dr-runtime/footprint-empty.md

$drill workloads agent/internal/runtime/testdata/runtime-drill/workloads.json
wait_for "both Replicas run and are ready" '[ "$(field r-web1 ready)" = true ] && [ "$(field r-ticker ready)" = true ]'
pass "a document's Replicas run: nginx passed its TCP startup and HTTP readiness checks, the ticker its command check"
[ "$(field r-web1 ports)" = "[80]" ] || fail "nginx's listening ports are $(field r-web1 ports)"
pass "the containers stream names nginx's listening port 80"
[ -e /run/fastploy/runc/fastploy/r-web1/state.json ] && [ ! -e /run/containerd/runc/fastploy ] ||
  fail "runc keeps its state outside /run/fastploy/runc"
pass "runc keeps the containers' state in /run/fastploy/runc, nothing under a distribution containerd's /run/containerd"
logs="$($drill get 'v1/runtime/containers/r-ticker/logs?environment=env-prod&tail=4')"
[[ "$logs" == *'"stream":"stdout","log":"tick'* && "$logs" == *'"stream":"stderr","log":"warn'* ]] ||
  fail "the ticker's logs: $logs"
pass "logs through the gateway: $(echo "$logs" | tail -1)"
$drill get 'v1/runtime/containers/r-ticker/logs?environment=env-other' >/dev/null 2>&1 && fail "another Environment read logs"
pass "logs refuse another Environment"
out="$(echo -n hello | $drill exec r-web1 env-prod sh -c 'cat; echo; nginx -v 2>&1; exit 5' || echo "code=$?")"
[[ "$out" == *hello* && "$out" == *nginx/* && "$out" == *code=5* ]] || fail "exec: $out"
pass "exec through the gateway: stdin, stdout, stderr and exit code 5"
memory="$($drill get v1/runtime/stats | node -e 'const s=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(s.containers.find(c=>c.id==="r-web1").memoryLimitBytes)')"
[ "$memory" = 134217728 ] || fail "nginx's memory limit is $memory"
pass "stats: nginx's cgroup has memory.max 128 MiB"
$drill exec r-ticker env-prod touch /tmp/crash </dev/null
wait_for "the ticker restarts" '[ "$(field r-ticker restarts)" = 1 ] && [ "$(field r-ticker phase)" = "\"RUNNING\"" ]'
pass "a crash restarts the container: $(field r-ticker lastExit)"
previous="$($drill get 'v1/runtime/containers/r-ticker/logs?environment=env-prod&previous=true&tail=5')"
[[ "$previous" == *'crashing on purpose'* ]] || fail "the previous run's log: $previous"
pass "the previous run's log: $(echo "$previous" | tail -1)"
since="$(date -u -d '-2 minutes' +%Y-%m-%dT%H:%M:%SZ)"
resumed="$($drill get "v1/runtime/containers/r-ticker/logs?environment=env-prod&since=$since")"
[[ "$resumed" == *'crashing on purpose'* && "$(echo "$resumed" | tail -1)" == *'"log":"'* ]] ||
  fail "logs since a time before the restart: $resumed"
pass "logs since a time read the run before the restart too: $(echo "$resumed" | grep -c .) entries"
web="$(pid r-web1)" ticker="$(pid r-ticker)"
systemctl restart dr-runtime-agent 2>/dev/null || { systemctl stop dr-runtime-agent; start_agent; }
sleep 3
wait_for "the Agent adopts both" '[ "$(field r-web1 ready)" = true ] && [ "$(field r-ticker phase)" = "\"RUNNING\"" ]'
[ "$(pid r-web1)" = "$web" ] && [ "$(pid r-ticker)" = "$ticker" ] || fail "an Agent restart restarted a container"
[ "$(field r-ticker restarts)" = 1 ] || fail "the restarts were lost"
pass "an Agent restart keeps every container's process ($web, $ticker) and its restart count"
# kept PHRASE: every container keeps its process and its restart count for 15 seconds, longer than the 10-second
# backoff a container taken for exited would start again after.
kept() {
  for _ in $(seq 15); do
    sleep 1
    [ "$(pid r-web1)" = "$web" ] && [ "$(pid r-ticker)" = "$ticker" ] && [ "$(field r-web1 restarts)" = 0 ] &&
      [ "$(field r-ticker restarts)" = 1 ] || { containers; fail "$1 restarted a container"; }
  done
}
systemctl restart fastploy-containerd
kept "a containerd restart"
pass "a containerd restart keeps every container's process and its restart count for 15 seconds"

# A newer bundle whose containerd differs (upstream's binary with one byte appended, which runs the same) upgrades the
# running containerd through bundle.apply, and keeps every container.
mkdir -p /root/dr-runtime/bin2 && cp /root/dr-runtime/bin/* /root/dr-runtime/bin2/ && printf '\0' >> /root/dr-runtime/bin2/containerd
containerd_pid="$(systemctl show --property MainPID --value fastploy-containerd)"
outcome="$(result "$(bundle 0.0.2 "$(date -u +%FT%TZ)" /root/dr-runtime/bin2)")"
[ "$outcome" = "SUCCEEDED: Server bundle 0.1.0 installed." ] || fail "the newer bundle.apply: $outcome"
[ "$(sha /usr/local/lib/fastploy/bin/containerd)" = "$(sha /root/dr-runtime/bin2/containerd)" ] || fail "containerd was not upgraded"
[ "$(systemctl show --property MainPID --value fastploy-containerd)" != "$containerd_pid" ] || fail "containerd was not restarted"
systemctl is-active --quiet fastploy-containerd || fail "the upgraded containerd is not active"
kept "a containerd upgrade"
wait_for "both Replicas stay ready" '[ "$(field r-web1 ready)" = true ] && [ "$(field r-ticker ready)" = true ]'
pass "a newer bundle upgrades containerd ($containerd_pid to $(systemctl show --property MainPID --value fastploy-containerd)) and keeps every container's process"

log "footprint with the drill's two containers, over 60 seconds"
footprint | tee /root/dr-runtime/footprint-two.md
log "disk"
images="$(du -sb /var/lib/fastploy/containerd/io.containerd.content.v1.content /var/lib/fastploy/containerd/io.containerd.snapshotter.v1.overlayfs 2>/dev/null | awk '{s+=$1} END {print s+0}')"
echo "| Path | Bytes |"
echo "| --- | --- |"
du -sb /usr/local/lib/fastploy/bin/* /usr/local/bin/fastploy-agent | awk '{printf "| `%s` | %d |\n", $2, $1}'
du -sb /var/lib/fastploy/* | awk '{printf "| `%s` | %d |\n", $2, $1}'
echo "| images (containerd's content and snapshots) | $images |"
echo "| \`/var/lib/fastploy\` without images | $(( $(du -sb /var/lib/fastploy | cut -f1) - images )) |"

node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));d.replicas=d.replicas.filter(r=>r.id!=="r-ticker");console.log(JSON.stringify(d))' \
  agent/internal/runtime/testdata/runtime-drill/workloads.json > /root/dr-runtime/one.json
$drill workloads /root/dr-runtime/one.json
wait_for "the ticker is removed" '[ -z "$(pid r-ticker)" ] && [ "$(field r-ticker id)" = null ]'
pass "a Replica dropped from the document is stopped and removed"
# --- the event journal and report.runtime -------------------------------------------------------------------------
# The stand-in keeps report.runtime's cursor as the API does (GET /runtime: every report received and every event
# applied; POST /runtime/conflict: the next events or heartbeat answers 409).
runtime_json() { curl -fsS http://127.0.0.1:3899/runtime; }
# runtime_check SCRIPT: runs SCRIPT with r, the stand-in's /runtime, and prints what it returns; fails on a throw.
runtime_check() { runtime_json | node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8"));const f=new Function("r",process.argv[1]);try{console.log(f(r))}catch(e){console.error(e.message);process.exit(1)}' "$1"; }
beats0="$(runtime_check 'return r.reports.filter(x=>x.kind==="heartbeat"&&x.status===200).length')"
contiguous='const a=r.applied;for(let i=1;i<a.length;i++){if(a[i].epoch===a[i-1].epoch&&a[i].sequence!==a[i-1].sequence+1)throw new Error(`event ${a[i].sequence} follows ${a[i-1].sequence}`)}if(!r.epoch||a.length===0)throw new Error("no events");return `epoch ${r.epoch}, ${a.length} events up to ${r.sequence}, ${r.snapshots} snapshots`'
out="$(runtime_check "$contiguous")" || fail "report.runtime: $out"
pass "report.runtime: events arrive in order, each once, numbered within one epoch: $out"
coalesced='const by={};let min=1e9;for(const e of r.applied){const p=by[e.replica];if(p&&p.epoch===e.epoch){min=Math.min(min,Date.parse(e.at)-Date.parse(p.at))}by[e.replica]=e}if(min<245)throw new Error(`two events of one container ${min} ms apart`);const web=r.applied.filter(e=>e.replica==="r-web1");return `nginx started in ${web.length} events (${web.map(e=>e.phase+(e.ready?"/ready":"")).join(", ")}); closest events of one container ${min} ms apart`'
out="$(runtime_check "$coalesced")" || fail "coalescing: $out"
pass "each container's changes within 250 ms are one event: $out"
removed='const e=r.applied.filter(e=>e.replica==="r-ticker").at(-1);if(!e||e.phase!==null)throw new Error("no removal event for r-ticker");return `r-ticker removed at sequence ${e.sequence}`'
out="$(runtime_check "$removed")" || fail "the removal event: $out"
pass "a Replica dropped from the document is a removal event: $out"
beats="const h=r.reports.filter(x=>x.kind==='heartbeat'&&x.status===200).slice($beats0).map(x=>Date.parse(x.at));const gaps=h.slice(1).map((t,i)=>(t-h[i])/1000);if(gaps.length<2)throw new Error(h.length+' heartbeats');if(gaps.some(g=>g<13||g>17))throw new Error('heartbeats '+gaps.join(', ')+' s apart');return h.length+' heartbeats, '+gaps.map(g=>g.toFixed(1)).join(', ')+' s apart'"
wait_for "three heartbeats" 'runtime_check "$beats" >/dev/null 2>&1'
pass "a heartbeat every 15 seconds: $(runtime_check "$beats")"
snapshots="$(runtime_check 'return r.snapshots')"
curl -fsS -X POST http://127.0.0.1:3899/runtime/conflict >/dev/null
wait_for "a snapshot after a 409" '[ "$(runtime_check "return r.snapshots")" -gt "$snapshots" ]'
out="$(runtime_check 'const i=r.reports.findLastIndex(x=>x.status===409);const s=r.reports.slice(i+1).find(x=>x.kind==="snapshot");if(!s)throw new Error("no snapshot after the 409");return `409 to a ${r.reports[i].kind}, then a snapshot of ${s.containers} containers at ${s.sequence}`')" ||
  fail "the 409: $out"
pass "a 409 is answered with a snapshot: $out"
before="$(runtime_check 'return `${r.epoch} ${r.sequence} ${r.reports.length}`')"
read -r epoch sequence reports <<<"$before"
systemctl restart dr-runtime-agent 2>/dev/null || { systemctl stop dr-runtime-agent; start_agent; }
wait_for "the restarted Agent reports" "runtime_check 'return r.reports.length' | awk '{exit !(\$1 > $reports)}'"
wait_for "an event after the restart" '[ "$(runtime_check "return r.sequence")" -gt "$sequence" ]'
out="$(runtime_check "const later=r.reports.slice($reports);if(later.some(x=>x.epoch!==\"$epoch\"))throw new Error('another epoch after the restart');if(later.some(x=>x.status===409))throw new Error('a 409 after the restart');const first=r.applied.find(e=>e.sequence>$sequence);if(!first||first.sequence!==$sequence+1)throw new Error('the first event after the restart is not the next sequence');return \`epoch $epoch kept, sequence $sequence then \${first.sequence}, no snapshot needed\`")" ||
  fail "the restart: $out"
pass "an Agent restart resumes the journal: $out"
# --- forward and archive streams ----------------------------------------------------------------------------------
out="$(printf 'GET / HTTP/1.0\r\nHost: drill\r\n\r\n' | $drill forward r-web1 env-prod 80)"
[[ "$out" == *"200 OK"* && "$out" == *"nginx"* ]] || fail "a forward to nginx's port 80: $out"
pass "a forward stream through the gateway reaches nginx's port 80 inside its network: $(echo "$out" | head -1 | tr -d '\r')"
printf 'x' | $drill forward r-web1 env-other 80 >/dev/null 2>&1 && fail "a forward named another Environment"
pass "a forward refuses another Environment"
$drill get 'v1/runtime/containers/r-web1/archive?environment=env-prod&path=/usr/share/nginx/html' > /root/dr-runtime/html.tar.gz
listing="$(tar -tzvf /root/dr-runtime/html.tar.gz)"
[[ "$listing" == *"html/index.html"* ]] || fail "the archive of nginx's html: $listing"
pass "an archive stream through the gateway reads nginx's /usr/share/nginx/html as a tar.gz without exec: $(echo "$listing" | grep -c .) entries"
out="$($drill exec r-web1 env-prod sh -c 'head -c 314572800 /dev/zero | tail -n 1 >/dev/null' </dev/null 2>&1 || echo "code=$?")"
[[ "$out" == *oomKilled* && "$out" == *code=137* ]] || fail "an exec past memory.max: $out"
pass "an exec the kernel killed for the container's memory ends with code 137 and oomKilled in its exit frame"
# --- sealed bundles and fastploy-init -----------------------------------------------------------------------------
# A sealed bundle (a Redis password, PostgreSQL's database and password, a file mount) sealed to the Server's key and
# served by the stand-in as GET /v1/artifacts/sealed.<hash>; Redis runs with `--requirepass $(REDIS_PASSWORD)` and
# PostgreSQL with `-c cron.database_name=$(POSTGRES_DB)`, both expanded by fastploy-init. Then the runtime "reboots"
# with the control plane stopped: every container killed, containerd's state and the tmpfs under /run cleared.
secret="drill-$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')"
node -e 'const [secret]=process.argv.slice(1);console.log(JSON.stringify({variables:[{name:"REDIS_PASSWORD",value:secret},{name:"POSTGRES_PASSWORD",value:secret},{name:"POSTGRES_DB",value:"drill"}],files:[{path:"/etc/drill/secret.txt",mode:0o440,content:Buffer.from("file "+secret).toString("base64")}],registry:null}))' "$secret" > /root/dr-runtime/bundle.json
hash="$($drill seal /root/dr-runtime/identity /root/dr-runtime/bundle.json)"
rm /root/dr-runtime/bundle.json
node -e '
const [file, hash] = process.argv.slice(1);
const d = JSON.parse(require("fs").readFileSync(file, "utf8"));
const probe = (command) => ({http: null, tcp: null, command, initialDelaySeconds: 0, periodSeconds: 2, timeoutSeconds: 5, failureThreshold: 3, successThreshold: 1});
const sealed = (id, image, args, readiness) => ({id, app: "app-" + id, environment: "env-prod", priority: "PRODUCTION", state: "RUN",
  spec: {image, command: null, args, sealed: hash, workingDir: null, user: null,
    resources: {cpuLimitMillis: null, cpuReservationMillis: null, memoryLimitBytes: 268435456, pidsLimit: null},
    stopSignal: "SIGTERM", gracePeriodSeconds: 20, startup: null, readiness, volumes: []}});
d.replicas = d.replicas.filter((r) => r.id === "r-web1").concat([
  sealed("r-redis", "docker.io/library/redis@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe",
    ["redis-server", "--requirepass", "$(REDIS_PASSWORD)"],
    probe(["sh", "-c", "[ \"$(redis-cli --no-auth-warning -a \"$REDIS_PASSWORD\" ping)\" = PONG ]"])),
  sealed("r-pg", "docker.io/library/postgres@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73",
    ["postgres", "-c", "cron.database_name=$(POSTGRES_DB)"], probe(["pg_isready", "-U", "postgres"])),
]);
console.log(JSON.stringify(d));' agent/internal/runtime/testdata/runtime-drill/workloads.json "$hash" > /root/dr-runtime/sealed.json
$drill workloads /root/dr-runtime/sealed.json >/dev/null
wait_for "Redis and PostgreSQL are ready" '[ "$(field r-redis ready)" = true ] && [ "$(field r-pg ready)" = true ]'
[ -f "/var/lib/fastploy/artifacts/$hash.age" ] || fail "the sealed bundle is not kept"
pass "the sealed bundle ${hash:0:12} is fetched by hash and kept sealed; Redis passed its authenticated command check"
redis_checks() {
  out="$($drill exec r-redis env-prod redis-cli ping </dev/null 2>&1 || true)"
  [[ "$out" == *NOAUTH* ]] || fail "Redis answered without its password: $out"
  out="$($drill exec r-redis env-prod sh -c 'redis-cli --no-auth-warning -a "$REDIS_PASSWORD" ping' </dev/null)"
  [ "$(echo "$out" | tr -d '\r\n')" = PONG ] || fail "Redis refused its sealed password: $out"
}
redis_checks
pass "Redis started from \`--requirepass \$(REDIS_PASSWORD)\` refuses no password and takes the sealed one"
out="$($drill exec r-redis env-prod cat /proc/1/cmdline </dev/null | tr '\0' ' ')"
[[ "$out" == redis-server* ]] || fail "PID 1 is not Redis: $out"
out="$($drill exec r-redis env-prod env </dev/null)"
[[ "$out" == *"REDIS_PASSWORD=$secret"* ]] || fail "env in the container lacks the variable"
out="$($drill exec r-redis env-prod cat /etc/drill/secret.txt </dev/null)"
[ "$out" = "file $secret" ] || fail "the file mount holds $out"
pass "PID 1 is redis-server itself, env in an exec shows the variables, the file mount holds its content"
out="$($drill exec r-pg env-prod psql -U postgres -tAc 'show cron.database_name' </dev/null | tr -d '\r\n ')"
[ "$out" = drill ] || fail "PostgreSQL's cron.database_name is $out"
pass "PostgreSQL started from \`-c cron.database_name=\$(POSTGRES_DB)\` has cron.database_name = $out"
plain="$(grep -rlF "$secret" /var/lib/fastploy /root/dr-runtime/journal /root/dr-runtime/sealed 2>/dev/null || true)"
[ -z "$plain" ] || fail "the plain value is on disk in $plain"
[ "$(stat -f -c %T /run/fastploy/secrets)" = tmpfs ] || fail "/run/fastploy/secrets is not tmpfs"
pass "no plain value under /var/lib/fastploy (containerd's metadata, the document, the bundles) or in the work journal; the opened values live on tmpfs only"
# The Server reboots with the control plane stopped; the Agent comes back as a unit enabled at boot.
printf 'secret=%q\nredis=%q\n' "$secret" "$(pid r-redis)" > /root/dr-runtime/rt17.state
chmod 600 /root/dr-runtime/rt17.state
systemctl stop dr-runtime-cp dr-runtime-agent
cat > /etc/systemd/system/dr-runtime-agent-boot.service <<'UNIT'
[Unit]
Description=The runtime drill's Agent, across a reboot
After=fastploy-containerd.service
[Service]
Environment=FASTPLOY_IDENTITY_DIR=/root/dr-runtime/identity FASTPLOY_JOURNAL_DIR=/root/dr-runtime/journal FASTPLOY_AGENTS_HOST=agents.drill.test
ExecStart=/usr/local/bin/fastploy-agent run
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable -q dr-runtime-agent-boot
log "rebooting $(hostname) with the control plane stopped"
systemd-run --unit dr-runtime-reboot --on-active=2 systemctl reboot >/dev/null
REMOTE
} | on 'bash -s'
sleep 20
for _ in $(seq 60); do on 'test -e /run/systemd/system' 2>/dev/null && break; sleep 5; done
{ printf '%s\n' "$helpers"; cat <<'REMOTE'
# shellcheck disable=SC1091
. /root/dr-runtime/rt17.state
# Without the control plane there is no exec through the gateway: redis-cli runs in Redis's own namespaces.
redis_ready() { [ -n "$(pid r-redis)" ] && [ "$(pid r-redis)" != "$redis" ] && [ "$(nsenter -t "$(pid r-redis)" -m -n -- redis-cli --no-auth-warning -a "$secret" ping </dev/null 2>/dev/null)" = PONG ]; }
wait_for "Redis is back after the reboot, without the control plane" 'redis_ready'
[ -n "$(pid r-pg)" ] && [ -n "$(pid r-web1)" ] || fail "an App did not start after the reboot"
[ -d /run/fastploy/secrets/r-redis ] && [ "$(stat -f -c %T /run/fastploy/secrets)" = tmpfs ] || fail "the tmpfs was not opened again"
pass "after a reboot with the control plane stopped, every App starts from its bundle kept sealed on disk: Redis ($redis, then $(pid r-redis)) takes its password"
systemctl disable -q --now dr-runtime-agent-boot
rm -f /etc/systemd/system/dr-runtime-agent-boot.service /root/dr-runtime/rt17.state
systemctl daemon-reload
start_agent
systemd-run --unit dr-runtime-cp --collect $drill serve
sleep 1
for _ in $(seq 60); do curl -fsS http://127.0.0.1:3899/state | grep '"sessions":[1-9]' >/dev/null && break; sleep 1; done
$drill workloads /root/dr-runtime/one.json >/dev/null
wait_for "the sealed Replicas are removed" '[ -z "$(pid r-redis)" ] && [ -z "$(pid r-pg)" ] && [ "$(field r-redis id)" = null ]'
[ ! -e /run/fastploy/secrets/r-redis ] && [ ! -e /run/fastploy/secrets/r-pg ] || fail "a removed container's tmpfs is left"
[ -z "$(ls /var/lib/fastploy/artifacts)" ] || fail "a bundle no Replica names is kept: $(ls /var/lib/fastploy/artifacts)"
pass "removing the Replicas removes their tmpfs and the bundle no Replica names"
log "cleaning up"
systemctl stop dr-runtime-agent dr-runtime-cp || true
$drill uninstall-proxy
$drill uninstall-runtime
[ ! -e /sys/fs/cgroup/fastploy ] && [ -z "$(pgrep -f 'tick |nginx: master|redis-server|postgres -c')" ] || fail "a container outlived the uninstall"
fastploy-agent firewall uninstall
rm -rf /var/lib/fastploy /usr/local/bin/fastploy-agent /root/dr-runtime
rmdir /etc/fastploy 2>/dev/null || true
[ ! -e /usr/local/lib/fastploy ] && [ ! -e /run/fastploy/runc ] || fail "the runtime's programs or runc's state outlived the uninstall"
systemctl --failed --no-legend
pass "the Server is bare again"
REMOTE
} | on 'bash -s'
