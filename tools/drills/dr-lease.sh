#!/usr/bin/env bash
# The lease drill, its cases for fenceable workloads written straight into the database rather than run on
# the runtime: the real control plane on this machine and two Servers installed
# by the real `fastploy-agent install`, as tools/drills/dr-traffic.sh stands them up (A <public server>, B a drill
# guest on <test bed> behind NAT). Each Server owns one fenceable workload, written straight into workload_ownership
# (cron:drilla on A, cron:drillb on B), and the drill reads the Agents' fences from
# /var/lib/fastploy/agent/lease/lease.json and their journals.
#
#   tools/drills/dr-lease.sh up <public server> <test bed>   dr-traffic.sh's up, with this drill's work directory
#   tools/drills/dr-lease.sh run                             the cases below, writing $DR_LEASE_WORK/result.txt
#   tools/drills/dr-lease.sh down                            dr-traffic.sh's down
#
# The cases: (1) the control plane unreachable with the mesh up: nothing fences past L; (2) a one-Server Compute (B
# out of the Apps role) with the control plane unreachable: A never fences; (3) A cut off from everything (its probes
# dropped, both tunnels down): A fences at its lease's end, counted from the heartbeat it sent, and B, whose only peer
# is down, fences too; both run again once a renewal's revision is applied; (4) A cut off from the control plane only
# while its workload moves to B: A fences on B's first "moved" answer, within its lease; (5) B frozen for longer than L
# (`incus pause`, CLOCK_BOOTTIME runs on): B resumes fenced, and runs again after its next renewal. "The control plane
# unreachable" is both SSH tunnels to the gateway stopped; the control plane itself keeps running, so its rows show
# the renewals stopping. Both Servers are held with flock on /run/fastploy-drill.lock while the drill runs.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="${DR_LEASE_WORK:-/tmp/dr-lease}"
export DR_TRAFFIC_WORK="$work"
guest=dr-traffic-b
L=90
P=10
locks=()
log() { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*" | tee -a "$work/result.txt"; }
fail() { log "FAIL: $*"; exit 1; }
pass() { log "PASS: $*"; }
ssh_to() { ssh -o StrictHostKeyChecking=accept-new -o ProxyCommand="tailscale nc %h %p" "$@"; }
sql() { docker exec dr-traffic-pg psql -U postgres fastploy -Atc "$1"; }
on_a() { ssh_to "root@$(cat "$work/a")" "$1"; }
on_b() { printf '%s\n' "$1" | ssh_to "root@$(cat "$work/bed")" "incus exec $guest -- sh"; }
id_of() { sql "select id from \"ComputeNode\" where name='$1'"; }

# hold HOST: flock on HOST's drill lock until this script ends. A subshell of its own keeps the FIFO the remote side
# reads open, so no tunnel or other child inherits it and holds the lock after the script.
hold() {
  local fifo="$work/lock-$1"
  rm -f "$fifo" "$work/lock-$1.out" && mkfifo "$fifo"
  ssh_to "root@$1" 'flock -w 600 /run/fastploy-drill.lock -c "echo held; cat >/dev/null"' <"$fifo" >"$work/lock-$1.out" &
  (exec 3>"$fifo" && exec sleep 86400) &
  locks+=("$!")
  for _ in $(seq 600); do grep -q held "$work/lock-$1.out" 2>/dev/null && return 0; sleep 1; done
  fail "the drill lock on $1 was not free within 10 minutes"
}
release() { [ "${#locks[@]}" -eq 0 ] || kill "${locks[@]}" 2>/dev/null || true; }
trap release EXIT

# fenced SERVER WORKLOAD: the reason the Agent fenced it, empty when it runs.
fenced() {
  local read='cat /var/lib/fastploy/agent/lease/lease.json 2>/dev/null || echo {}'
  { if [ "$1" = a ]; then on_a "$read"; else on_b "$read"; fi; } |
    node -e 'const s=JSON.parse(require("fs").readFileSync(0,"utf8")||"{}");console.log((s.fenced??{})[process.argv[1]]??"")' "$2"
}

# fence_time SERVER WORKLOAD SINCE: the Agent's journal time of the fence, in seconds since the epoch.
fence_time() {
  local q="journalctl -u fastploy-agent --since '@$3' -o short-unix --no-pager | grep 'a workload is fenced' | grep 'workload=$2' | head -1 | cut -d' ' -f1"
  if [ "$1" = a ]; then on_a "$q"; else on_b "$q"; fi
}

t0() { sql "select extract(epoch from \"renewedAt\") from server_lease where \"serverId\"='$1'"; }
wake() { sql "select pg_notify('fastploy_node_work', json_build_object('nodeId', id)::text) from \"ComputeNode\" where \"computeId\"='$(cat "$work/compute")'" >/dev/null; }

tunnel() {
  nohup ssh -o StrictHostKeyChecking=accept-new -o ProxyCommand="tailscale nc %h %p" -N -o ExitOnForwardFailure=yes \
    -o ServerAliveInterval=10 -R "$3:127.0.0.1:3850" "root@$2" >"$work/tunnel-$1.log" 2>&1 &
  echo $! >"$work/tunnel-$1.pid"
}
cut() { for side in "$@"; do kill "$(cat "$work/tunnel-$side.pid")" 2>/dev/null || true; done; }
mend() {
  for side in "$@"; do
    if [ "$side" = a ]; then tunnel a "$(cat "$work/a")" 3850; else tunnel b "$(cat "$work/bed")" 3852; fi
  done
}
probes_dropped() {
  local verb="$1"
  if [ "$verb" = on ]; then
    on_a 'nft -f - <<EOF
table inet dr_lease {
  chain input { type filter hook input priority -10; udp dport 51821 drop; udp sport 51821 drop; }
  chain output { type filter hook output priority -10; udp dport 51821 drop; udp sport 51821 drop; }
}
EOF'
  else
    on_a 'nft delete table inet dr_lease 2>/dev/null || true'
  fi
}

wait_until() {
  local what="$1" seconds="$2" check="$3"
  for _ in $(seq "$seconds"); do if eval "$check"; then return 0; fi; sleep 1; done
  fail "$what"
}

# heard_each_other: both Servers' last heartbeats report a contact from the other.
heard_each_other() {
  [ "$(sql "select count(*) from server_lease, jsonb_array_elements(contacts) c where c->>'at' is not null")" = 2 ]
}
renewed_since() { [ "$(sql "select count(*) from server_lease where \"serverId\"='$1' and \"renewedAt\" > to_timestamp($2)")" = 1 ]; }
running() { [ -z "$(fenced "$1" "$2")" ]; }

setup() {
  a_id="$(id_of "$(cat "$work/a")")"
  b_id="$(sql "select id from \"ComputeNode\" where \"computeId\"='$(cat "$work/compute")' and id <> '$a_id'")"
  sql "insert into workload_ownership (workload, \"serverId\", epoch, \"updatedAt\") values
    ('cron:drilla', '$a_id', 1, now()), ('cron:drillb', '$b_id', 1, now())
    on conflict (workload) do update set \"serverId\" = excluded.\"serverId\", epoch = 1, \"movedFrom\" = null" >/dev/null
  wake
  wait_until "both Servers hold their workload and hear each other" 120 \
    "running a cron:drilla && running b cron:drillb && heard_each_other"
  [ "$(on_a 'grep -c drilla /var/lib/fastploy/workloads/desired.json')" -ge 1 ] || fail "A's document does not own cron:drilla"
  pass "A owns cron:drilla and B cron:drillb at epoch 1; each reports a contact from the other"
}

mesh_up() {
  log "case 1: the control plane unreachable for L + 40 s with the mesh up"
  cut a b
  sleep $((L + 40))
  running a cron:drilla || fail "A fenced with B answering: $(fenced a cron:drilla)"
  running b cron:drillb || fail "B fenced with A answering: $(fenced b cron:drillb)"
  pass "nothing fenced $((L + 40)) s without the control plane, the mesh up"
  local since
  since="$(date +%s)"
  mend a b
  wait_until "both renew" 60 "renewed_since $a_id $since && renewed_since $b_id $since"
}

one_server() {
  log "case 2: a one-Server Compute (B leaves the Apps role) with the control plane unreachable for L + 60 s"
  sql "update \"ComputeNode\" set roles = '{build}' where id = '$b_id'" >/dev/null
  wake
  wait_until "A applies a network document without B" 60 \
    "[ \"\$(on_a 'grep -c $b_id /var/lib/fastploy/net/config.json || true')\" = 0 ]"
  probes_dropped on
  cut a b
  sleep $((L + 60))
  running a cron:drilla || fail "a one-Server Compute fenced: $(fenced a cron:drilla)"
  pass "a one-Server Compute's workload ran on $((L + 60)) s without the control plane or a peer"
  probes_dropped off
  local since
  since="$(date +%s)"
  mend a b
  sql "update \"ComputeNode\" set roles = '{general}' where id = '$b_id'" >/dev/null
  wake
  wait_until "both renew and A takes B back into its takeover set" 90 \
    "renewed_since $a_id $since && [ \"\$(on_a 'grep -c $b_id /var/lib/fastploy/net/config.json || true')\" -ge 1 ]"
  wait_until "B runs again" 90 "running b cron:drillb"
}

isolated() {
  log "case 3: A cut off from everything; B's only peer is A"
  local since t0a t0b fa fb
  since="$(date +%s)"
  probes_dropped on
  cut a b
  t0a="$(t0 "$a_id")" && t0b="$(t0 "$b_id")"
  wait_until "A fences" $((L + 40)) "! running a cron:drilla"
  wait_until "B fences" $((L + 40)) "! running b cron:drillb"
  fa="$(fence_time a cron:drilla "$since")" && fb="$(fence_time b cron:drillb "$since")"
  log "A: T0 $(date -u -r "${t0a%.*}" +%T), fenced at T0 + $(node -p "($fa - $t0a).toFixed(1)") s ($(fenced a cron:drilla))"
  log "B: T0 $(date -u -r "${t0b%.*}" +%T), fenced at T0 + $(node -p "($fb - $t0b).toFixed(1)") s ($(fenced b cron:drillb))"
  node -e "const d=$fa-$t0a, e=$fb-$t0b; process.exit(d >= $L - 5 && d <= $L + 2 && e >= $L - 5 && e <= $L + $P + 2 ? 0 : 1)" ||
    fail "a fence fell outside [T0 + L - 5 s, T0 + L + 2 s] (B: + P)"
  pass "an isolated Server fences at its lease's end, and its only peer fences too"
  probes_dropped off
  since="$(date +%s)"
  mend a b
  wait_until "both run again after a renewal" 90 "running a cron:drilla && running b cron:drillb"
  pass "both run again once a renewal's revision is applied ($(($(date +%s) - since)) s after the tunnels came back)"
}

moved() {
  log "case 4: A cut off from the control plane only, while cron:drilla moves to B"
  local since t0a fa
  cut a
  since="$(date +%s)"
  t0a="$(t0 "$a_id")"
  sql "update workload_ownership set \"serverId\" = '$b_id', epoch = 2, \"movedFrom\" = '$a_id' where workload = 'cron:drilla'" >/dev/null
  wake
  wait_until "A fences on B's answer" 60 "[[ \"\$(fenced a cron:drilla)\" == *moved* ]]"
  fa="$(fence_time a cron:drilla "$since")"
  log "A fenced at T0 + $(node -p "($fa - $t0a).toFixed(1)") s: $(fenced a cron:drilla)"
  node -e "process.exit($fa - $t0a < $L ? 0 : 1)" || fail "A's fence came only after its lease"
  pass "a \"moved\" answer fences at once, within the lease"
  mend a
  wait_until "A reports the move, and the control plane stops listing it" 90 \
    "[ -z \"\$(sql \"select \\\"movedFrom\\\" from workload_ownership where workload = 'cron:drilla'\")\" ]"
  running a cron:drilla && fail "A runs cron:drilla, which it no longer owns"
  pass "A stays fenced (no longer the owner) and its heartbeat clears the move"
}

frozen() {
  log "case 5: B frozen for L + 60 s; CLOCK_BOOTTIME runs on"
  local since
  ssh_to "root@$(cat "$work/bed")" "incus pause $guest"
  sleep $((L + 60))
  since="$(date +%s)"
  ssh_to "root@$(cat "$work/bed")" "incus start $guest"
  wait_until "B logs a fence after its resume" 60 "[ -n \"\$(fence_time b cron:drillb $since)\" ] || [ -n \"\$(fence_time b cron:drilla $since)\" ]"
  pass "B resumed fenced at $(date -u -r "$(fence_time b cron:drillb "$since" | cut -d. -f1)" +%T), $(($(date +%s) - since)) s after the thaw began"
  wait_until "B runs again after a renewal" 90 "running b cron:drillb"
  pass "B runs cron:drillb again after its renewal"
}

run() {
  : >"$work/result.txt"
  # The tunnels up started may be gone; the cases start with both up.
  cut a b
  mend a b
  hold "$(cat "$work/a")"
  hold "$(cat "$work/bed")"
  setup
  mesh_up
  one_server
  isolated
  moved
  frozen
  pass "DR-34 (the lease cases)"
}

case "${1:-}" in
up)
  mkdir -p "$work" && : >"$work/result.txt"
  hold "${2:?usage: dr-lease.sh up <public server> <test bed>}"
  hold "${3:?usage: dr-lease.sh up <public server> <test bed>}"
  "$here/dr-traffic.sh" up "$2" "$3"
  ;;
run) run ;;
down) "$here/dr-traffic.sh" down ;;
*) fail "usage: dr-lease.sh up <public server> <test bed> | run | down" ;;
esac
