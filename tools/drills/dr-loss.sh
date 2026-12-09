#!/usr/bin/env bash
# The Server-loss drill: the real control plane on this machine and
# two Servers installed by the real `fastploy-agent install`, as tools/drills/dr-traffic.sh stands them up (A <public
# server>, B a drill guest on <test bed> behind NAT), with dr-traffic.sh's App (two Replicas, at least one on B)
# answering over HTTPS through A's proxy, and a Cron job of it firing every minute, placed on B.
#
#   tools/drills/dr-loss.sh up <public server> <test bed>   dr-traffic.sh's up, with this drill's work directory
#   tools/drills/dr-loss.sh run                             the cases below, writing $DR_LOSS_WORK/result.txt
#   tools/drills/dr-loss.sh down                            dr-traffic.sh's down
#
# The App's answers are counted, not judged: until a Server is lost, a request A's proxy sends to its Replica there
# can fail, which is what the 45 s bound costs. The cases: (1) a blip: B's network down for 20 s, shorter than the 45 s
# a loss takes; nothing moves. (2) a partition
# from the control plane only: B's tunnel to the gateway down for 120 s while the mesh is up; nothing moves. (3) the
# control plane restarts (its gateway and worker with it); nothing moves. (4) B powered off (`incus stop --force`) 8 s
# after a renewal: the detector declares it lost and its Replicas start on A within 60 s. A heard B's probes until it
# went off, a few seconds after its last renewal (T0) and long before T0 + 75 s, so the lease rule moves the Cron job to
# A after T0 + 180 s, with its due times from B's last contact on. With B, its only
# peer, down, A fires every due time after the move on a heartbeat it asks for, and no due time runs twice. (5) B
# powered on again: it rejoins, applies the document without its old Replicas and runs none, learns its job moved and
# never fires it; A fires it. (6) a new job on B, B's tunnel down for 120 s with the mesh up, then B powered off: A
# heard from B more than a minute after T0, so the job stays on B and an Alert says so; A never fires it. (7) B powered
# on with its tunnel: it fires its job again and the Alerts resolve. The App is checked through A's proxy every
# second during every case. Both Servers are held with flock on /run/fastploy-drill.lock while the drill runs.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../.." && pwd)"
work="${DR_LOSS_WORK:-/tmp/dr-loss}"
export DR_TRAFFIC_WORK="$work"
guest=dr-traffic-b
locks=()
log() { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*" | tee -a "$work/result.txt"; }
fail() { log "FAIL: $*"; exit 1; }
pass() { log "PASS: $*"; }
ssh_to() { ssh -o StrictHostKeyChecking=accept-new -o ProxyCommand="tailscale nc %h %p" "$@"; }
sql() { docker exec dr-traffic-pg psql -U postgres fastploy -Atc "$1"; }
on_a() { ssh_to "root@$(cat "$work/a")" "$1"; }
on_bed() { ssh_to "root@$(cat "$work/bed")" "$1"; }
on_b() { printf '%s\n' "$1" | on_bed "incus exec $guest -- sh"; }

# hold HOST: flock on HOST's drill lock until this script ends (as dr-lease.sh holds it).
hold() {
  local fifo="$work/lock-$1"
  rm -f "$fifo" "$work/lock-$1.out" && mkfifo "$fifo"
  ssh_to "root@$1" 'flock -w 600 /run/fastploy-drill.lock -c "echo held; cat >/dev/null"' <"$fifo" >"$work/lock-$1.out" &
  (exec 3>"$fifo" && exec sleep 86400) &
  locks+=("$!")
  for _ in $(seq 600); do grep -q held "$work/lock-$1.out" 2>/dev/null && return 0; sleep 1; done
  fail "the drill lock on $1 was not free within 10 minutes"
}
release() {
  [ -z "${watcher:-}" ] || kill "$watcher" 2>/dev/null || true
  [ "${#locks[@]}" -eq 0 ] || kill "${locks[@]}" 2>/dev/null || true
}
trap release EXIT

wait_until() {
  local what="$1" seconds="$2" check="$3"
  for _ in $(seq "$seconds"); do if eval "$check"; then return 0; fi; sleep 1; done
  fail "$what"
}

app() { cat "$work/app"; }
# The App's Replicas meant to run, as id@server, sorted.
live() { sql "select id || '@' || \"serverId\" from replica where \"appId\" = '$(app)' and \"desiredState\" <> 'STOP' order by id"; }
ready_on() { sql "select count(*) from replica where \"appId\" = '$(app)' and \"serverId\" = '$1' and \"desiredState\" = 'RUN' and ready"; }
lost_at() { sql "select coalesce(extract(epoch from \"lostAt\")::text, '') from \"ComputeNode\" where id = '$b_id'"; }
session_open() { [ "$(sql "select count(*) from \"AgentSession\" where \"serverId\" = '$1' and \"closedAt\" is null")" = 1 ]; }
job() { cat "$work/job"; }
owner() { sql "select \"serverId\" || ' epoch ' || epoch from workload_ownership where workload = 'cron:$(job)'"; }
# twice: the due times more than one run fired, and runs_on SERVER SINCE: the runs SERVER fired due at or after SINCE.
twice() { sql "select count(*) from (select \"dueAt\" from \"AppJobRun\" where \"cronJobId\" = '$(job)' and status <> 'SKIPPED' group by \"dueAt\" having count(*) > 1) d"; }
runs_on() { sql "select count(*) from \"AppJobRun\" where \"cronJobId\" = '$(job)' and status <> 'SKIPPED' and \"serverId\" = '$1' and \"dueAt\" >= to_timestamp($2)"; }
fenced_b() {
  on_b 'cat /var/lib/fastploy/agent/lease/lease.json 2>/dev/null || echo {}' |
    node -e 'const s=JSON.parse(require("fs").readFileSync(0,"utf8")||"{}");console.log((s.fenced??{})[process.argv[1]]??"")' "cron:$(job)"
}
wake() { sql "select pg_notify('fastploy_node_work', json_build_object('nodeId', id)::text) from \"ComputeNode\" where \"computeId\"='$(cat "$work/compute")'" >/dev/null; }

# watch: asks the App through A's proxy every second, one line per answer in $work/answers ("<epoch> ok|fail").
watch_app() {
  : >"$work/answers"
  (while true; do
    local answer
    answer="$(curl -sS --max-time 2 --cacert "$work/ca.pem" --resolve "$(cat "$work/hostname"):443:$(cat "$work/public")" \
      "https://$(cat "$work/hostname")/" 2>/dev/null || true)"
    if [[ "$answer" == *'Request served by'* ]]; then
      echo "$(date +%s) ok" >>"$work/answers"
    else
      echo "$(date +%s) fail" >>"$work/answers"
    fi
    sleep 1
  done) &
  watcher=$!
}
# failed_since EPOCH: how many of the App's answers since EPOCH failed, of how many.
failed_since() { awk -v t="$1" '$1 >= t { n++; if ($2 == "fail") f++ } END { printf "%d of %d", f, n }' "$work/answers"; }
no_failures_since() { [ "$(failed_since "$1" | cut -d' ' -f1)" = 0 ]; }

# steady SECONDS WHAT: for SECONDS, B is never declared lost and the App's Replicas stay where they were.
steady() {
  local before="$2"
  for _ in $(seq "$1"); do
    [ -z "$(lost_at)" ] || fail "B was declared lost"
    [ "$(live)" = "$before" ] || fail "the App's Replicas moved: $(live | tr '\n' ' ')"
    sleep 1
  done
}

# guest_relay: B's relay to the tunnel, which does not survive B's restart.
guest_relay() {
  on_bed "incus exec $guest -- systemctl stop dr-traffic-relay 2>/dev/null; incus exec $guest -- systemctl reset-failed dr-traffic-relay 2>/dev/null
    incus exec $guest -- systemd-run --unit dr-traffic-relay socat TCP-LISTEN:3850,bind=127.0.0.1,fork,reuseaddr TCP:192.168.50.1:3852 >/dev/null 2>&1" || true
}

tunnel_b() {
  nohup ssh -o StrictHostKeyChecking=accept-new -o ProxyCommand="tailscale nc %h %p" -N -o ExitOnForwardFailure=yes \
    -o ServerAliveInterval=10 -R "3852:127.0.0.1:3850" "root@$(cat "$work/bed")" >"$work/tunnel-b.log" 2>&1 &
  echo $! >"$work/tunnel-b.pid"
}

# job_on_b: the drill's Cron job, owned by B and fired there; one of an earlier run that is not B's is replaced.
job_on_b() {
  if [ -f "$work/job" ] && [ "$(owner | cut -d' ' -f1)" != "$b_id" ]; then
    log "the Cron job is not B's: deleting it for a new one"
    sql "delete from \"AppCronJob\" where id = '$(job)'" >/dev/null
    rm -f "$work/job"
  fi
  if [ ! -f "$work/job" ]; then
    # A Server closed to new work takes no job: the job goes to B.
    sql "update \"ComputeNode\" set schedulable = false where id = '$a_id'" >/dev/null
    (cd "$root" && source "$work/env.sh" && node_modules/.bin/tsx --env-file=.env.development \
      tools/drills/dr-traffic-control-plane.ts cron "$(app)" 2>/dev/null) >"$work/job"
    wait_until "the job is placed" 60 "[ -n \"\$(owner)\" ]"
    sql "update \"ComputeNode\" set schedulable = true where id = '$a_id'" >/dev/null
  fi
  [ "$(owner | cut -d' ' -f1)" = "$b_id" ] || fail "the Cron job is not B's: $(owner)"
  wait_until "B runs the Cron job" 180 "[ -z \"\$(fenced_b)\" ] && [ \"\$(runs_on $b_id 0)\" -ge 1 ]"
}

setup() {
  a_id="$(sql "select id from \"ComputeNode\" where name = '$(cat "$work/a")'")"
  b_id="$(sql "select id from \"ComputeNode\" where \"computeId\" = '$(cat "$work/compute")' and id <> '$a_id'")"
  [ -f "$work/app" ] || DR_TRAFFIC_DEPLOYS=1 DR_TRAFFIC_RATE=20 "$here/dr-traffic.sh" run >>"$work/result.txt"
  if [ "$(ready_on "$b_id")" = 0 ]; then
    log "deploying the App again, which places its Replicas on both Servers again"
    (cd "$root" && source "$work/env.sh" && node_modules/.bin/tsx --env-file=.env.development \
      tools/drills/dr-traffic-control-plane.ts deploy "$(app)" >/dev/null 2>&1)
  fi
  wait_until "two ready Replicas, one at least on B" 300 \
    "[ \"\$(ready_on $b_id)\" -ge 1 ] && [ \"\$(( \$(ready_on $a_id) + \$(ready_on $b_id) ))\" = 2 ]"
  job_on_b
  watch_app
  sleep 5
  no_failures_since 0 || fail "the App does not answer through A"
  pass "the App runs $(ready_on "$b_id") of its two ready Replicas on B and answers through A; B fires the Cron job ($(owner))"
}

blip() {
  log "case 1: B's network down for 20 s"
  local before since nic
  before="$(live)"
  since="$(date +%s)"
  nic="$(on_b "ip route show default | awk '{print \$5}'" | tr -d '\r')"
  on_b "systemd-run --unit dr-loss-blip sh -c 'ip link set $nic down; sleep 20; ip link set $nic up' >/dev/null 2>&1"
  steady 90 "$before"
  session_open "$b_id" || fail "B did not reconnect after the blip"
  log "the App failed $(failed_since "$since") answers through A"
  pass "nothing moved in 90 s after a 20 s blip"
}

partition() {
  log "case 2: B's tunnel to the gateway down for 120 s, the mesh up"
  local before since
  before="$(live)"
  since="$(date +%s)"
  kill "$(cat "$work/tunnel-b.pid")" 2>/dev/null || true
  steady 120 "$before"
  tunnel_b
  wait_until "B reconnects" 120 "session_open $b_id"
  grep -q "peers still reach it" "$work/cp.log" || fail "the control plane did not see B as partitioned"
  log "the App failed $(failed_since "$since") answers through A"
  pass "nothing moved in 120 s without B's tunnel; the control plane logged B as reached by its peers"
}

restart() {
  log "case 3: the control plane (its gateway and worker) restarts"
  local before since
  before="$(live)"
  since="$(date +%s)"
  pkill -f "tsx --env-file=.env.development src/main.ts" || true
  wait_until "the old gateway stops" 30 "! pgrep -f '$work/gateway' >/dev/null"
  (cd "$root" && source "$work/env.sh" && nohup node_modules/.bin/tsx --env-file=.env.development src/main.ts >>"$work/cp.log" 2>&1 &)
  wait_until "the control plane answers" 120 "curl -sf -o /dev/null http://127.0.0.1:3850/install.sh"
  wait_until "both Servers reconnect" 120 "session_open $a_id && session_open $b_id"
  steady 90 "$before"
  log "the App failed $(failed_since "$since") answers through A"
  pass "nothing moved in 90 s after the control plane restarted"
}

# off: powers B off; answers when, in seconds since the epoch.
off() {
  local at
  at="$(date +%s)"
  # incus may fail to unmount the stopped guest's volume; the guest is off all the same.
  on_bed "incus stop --force $guest" >/dev/null 2>&1 || true
  [ "$(on_bed "incus list $guest -c s -f csv")" = STOPPED ] || fail "B did not stop"
  echo "$at"
}

# back SINCE: powers B on and waits until the control plane takes it back.
back() {
  on_bed "incus start $guest"
  wait_until "B boots" 120 "on_b true"
  guest_relay
  wait_until "B reconnects" 180 "session_open $b_id"
  wait_until "the control plane takes B back" 180 "[ -z \"\$(lost_at)\" ]"
  log "B back $(($(date +%s) - $1)) s after it was powered on"
}

t0_of() { sql "select extract(epoch from \"renewedAt\")::int from server_lease where \"serverId\" = '$1'"; }
open_alerts() { sql "select kind || ': ' || detail from \"Alert\" where \"resolvedAt\" is null and kind <> 'CRON_JOB_FAILED'" | tr '\n' ' '; }
# since: the second from which the job's due times are its owner's.
since() { sql "select extract(epoch from since)::int from workload_ownership where workload = 'cron:$(job)'"; }
# contact_of SERVER: SERVER's last contact with B its latest renewal reports, in seconds since the epoch.
contact_of() { sql "select coalesce(max(extract(epoch from (c->>'at')::timestamptz))::int::text, '') from server_lease, jsonb_array_elements(contacts) c where \"serverId\" = '$1' and c->>'server' = '$b_id'"; }
# late_on SERVER SINCE: SERVER's runs due at or after SINCE that started more than 5 s late, and its due times skipped
# for want of a round trip.
late_on() { sql "select count(*) from \"AppJobRun\" where \"cronJobId\" = '$(job)' and status <> 'SKIPPED' and \"serverId\" = '$1' and \"dueAt\" >= to_timestamp($2) and \"startedAt\" > \"dueAt\" + interval '5 seconds'"; }
unanswered_on() { sql "select count(*) from \"AppJobRun\" where \"cronJobId\" = '$(job)' and status = 'SKIPPED' and \"serverId\" = '$1' and \"dueAt\" >= to_timestamp($2) and failure like '%no heartbeat answer%'"; }

power_off() {
  log "case 4: B powered off 8 s after a renewal, so A hears from it for a few seconds after its last renewal (T0)"
  local off lost replaced t0 contact moved since
  t0="$(t0_of "$b_id")"
  wait_until "B renews" 30 "[ \"\$(t0_of $b_id)\" != $t0 ]"
  sleep 8
  off="$(off)"
  wait_until "B is declared lost" 120 "[ -n \"\$(lost_at)\" ]"
  lost="$(lost_at)"
  wait_until "B's Replica is replaced on A" 120 "[ \"\$(ready_on $a_id)\" = 2 ]"
  replaced="$(date +%s)"
  log "B declared lost $(node -p "($lost - $off).toFixed(1)") s after it went off; two ready Replicas on A $((replaced - off)) s after"
  [ $((replaced - off)) -le 60 ] || fail "the replacement took more than 60 s"
  log "the App failed $(failed_since "$off") answers through A"
  pass "the replacement served within $((replaced - off)) s of the power-off"
  t0="$(t0_of "$b_id")"
  contact="$(contact_of "$a_id")"
  log "B's last renewal (T0) came $((off - t0)) s before it went off; A last heard from it at T0 + $((contact - t0)) s"
  [ $((contact - t0)) -ge 0 ] || log "A's last contact came before T0: this run does not show the amendment's case"
  [ $((contact - t0)) -lt 75 ] || fail "A heard from B at T0 + $((contact - t0)) s, after it went off"
  wait_until "the lease rule moves the Cron job to A" 600 "[ \"\$(owner | cut -d' ' -f1)\" = $a_id ]"
  moved="$(date +%s)"
  since="$(since)"
  log "the Cron job moved to A ($(owner)) at T0 + $((moved - t0)) s, its due times from T0 + $((since - t0)) s on"
  [ $((moved - t0)) -ge 180 ] || fail "the Cron job moved before T0 + 180 s"
  [ "$since" -ge "$contact" ] || fail "the moved job's due times start before A's last contact with B"
  [[ "$(open_alerts)" != *'cron job'* ]] || fail "an Alert says the Cron job is stuck: $(open_alerts)"
  # With B, its only peer, down, A fires each due time on a heartbeat it asks for.
  sleep 180
  [ "$(twice)" = 0 ] || fail "a due time ran twice"
  [ "$(runs_on "$a_id" "$moved")" -ge 2 ] || fail "A fired $(runs_on "$a_id" "$moved") runs in the 3 minutes after the move"
  [ "$(unanswered_on "$a_id" "$moved")" = 0 ] || fail "A skipped $(unanswered_on "$a_id" "$moved") due times for want of a round trip"
  [ "$(late_on "$a_id" "$((moved + 60))")" = 0 ] || fail "A started $(late_on "$a_id" "$((moved + 60))") runs more than 5 s late"
  pass "the lease rule moved the Cron job off the powered-off B after T0 + 180 s; A fires every due time with B down; no due time ran twice"
}

power_on() {
  log "case 5: B powered on again"
  local on tasks
  on="$(date +%s)"
  back "$on"
  tasks="$(on_b 'ls /run/fastploy/containerd/io.containerd.runtime.v2.task/fastploy 2>/dev/null' | tr '\n' ' ')"
  log "containers running on B: ${tasks:-none}"
  for replica in $(live | cut -d@ -f1); do [[ "$tasks" != *"$replica"* ]] || fail "B runs the App's Replica $replica"; done
  [ "$(ready_on "$a_id")" = 2 ] && [ "$(live | grep -c "@$b_id" || true)" = 0 ] ||
    fail "the App's Replicas changed on B's return: $(live | tr '\n' ' ')"
  wait_until "B reports it saw the move" 120 "[ -z \"\$(sql \"select \\\"movedFrom\\\" from workload_ownership where workload = 'cron:\$(job)'\")\" ]"
  wait_until "A fires the Cron job, its peer answering again" 180 "[ \"\$(runs_on $a_id $on)\" -ge 1 ]"
  sleep 60
  [ "$(runs_on "$b_id" "$on")" = 0 ] || fail "B fired the Cron job after it returned"
  [ "$(twice)" = 0 ] || fail "a due time ran twice"
  wait_until "the Alerts resolve" 120 "[ -z \"\$(open_alerts)\" ]"
  log "the App failed $(failed_since "$on") answers through A"
  pass "B rejoined with none of the App's Replicas (two on A, each once), learned its job moved and never fired it; A fires it"
}

vouched() {
  log "case 6: a new job on B, B's tunnel to the gateway down for 120 s with the mesh up, then B powered off"
  local off t0 contact
  job_on_b
  kill "$(cat "$work/tunnel-b.pid")" 2>/dev/null || true
  sleep 120
  off="$(off)"
  t0="$(t0_of "$b_id")"
  wait_until "the lease rule blocks the Cron job's move and says so" 600 "[[ \"\$(open_alerts)\" == *'more than a minute after it last reported'* ]]"
  contact="$(contact_of "$a_id")"
  log "A last heard from B at T0 + $((contact - t0)) s; B went off at T0 + $((off - t0)) s. Alerts open: $(open_alerts)"
  [ $((contact - t0)) -ge 75 ] || fail "A's last contact with B came before T0 + 75 s"
  sleep 60
  [ "$(owner | cut -d' ' -f1)" = "$b_id" ] || fail "the Cron job moved although A heard from B after T0 + 75 s: $(owner)"
  [ "$(runs_on "$a_id" "$off")" = 0 ] || fail "A fired the Cron job"
  pass "the Cron job stays B's, as A heard from B more than a minute after its last renewal; A never fired it"

  log "case 7: B powered on with its tunnel"
  local on
  on="$(date +%s)"
  tunnel_b
  back "$on"
  wait_until "B fires its Cron job again" 150 "[ \"\$(runs_on $b_id $on)\" -ge 1 ]"
  wait_until "the Alerts resolve" 120 "[ -z \"\$(open_alerts)\" ]"
  [ "$(runs_on "$a_id" "$off")" = 0 ] || fail "A fired the Cron job"
  [ "$(twice)" = 0 ] || fail "a due time ran twice"
  pass "B fires its Cron job again; the Alerts resolved; no due time ran twice"
}

run() {
  : >"$work/result.txt"
  hold "$(cat "$work/a")"
  hold "$(cat "$work/bed")"
  setup
  blip
  partition
  restart
  power_off
  power_on
  vouched
  pass "DR-29"
}

case "${1:-}" in
up)
  mkdir -p "$work" && : >"$work/result.txt"
  hold "${2:?usage: dr-loss.sh up <public server> <test bed>}"
  hold "${3:?usage: dr-loss.sh up <public server> <test bed>}"
  "$here/dr-traffic.sh" up "$2" "$3"
  ;;
run) run ;;
down) "$here/dr-traffic.sh" down ;;
*) fail "usage: dr-loss.sh up <public server> <test bed> | run | down" ;;
esac
