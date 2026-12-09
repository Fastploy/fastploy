#!/usr/bin/env bash
# The Agent update drill: the Agent's update and its rollback, on a bare test-bed Server under real systemd.
#
#   tools/drills/dr-5-agent-update.sh <server>
#
# The control plane is a stand-in on the Server's loopback (agent/internal/update/testdata/dr5-control-plane): the
# real gateway in front of a small API that serves work, results, release files and confirmations. The drill builds the
# Agent four times, as 0.62.0, 0.63.0 and 0.65.0, each trusting a release key of the drill's own (never Fastploy's),
# and as 0.64.0 a build that never confirms (it only sleeps). It installs 0.62.0 with fastploy-agent.service and the
# fastploy-agent-update@.service template the Agent ships, then updates it:
#   1. to 0.63.0, which confirms through its session;
#   2. to 0.64.0, which never confirms: the supervisor restores 0.63.0 at 90 seconds, which reports ROLLED_BACK;
#   3. to 0.65.0, whose sessions the control plane refuses: it confirms over HTTPS, POST /v1/installed.
# Each Agent names its update only because the drill installs the update's unit, as install does. Then it removes everything it added and checks the Server is as before: the same listeners and no failed unit. The
# Server is reached with `tailscale ssh root@<server>`; run it from a checkout with Go and Node.
set -euo pipefail

server="${1:?usage: dr-5-agent-update.sh <server>}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
agent="$here/../../agent"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

on() { timeout 300 tailscale ssh "root@$server" "$@"; }
log() { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }
fail() { log "FAIL: $*" >&2; exit 1; }
admin() { on "curl -fsS -X $1 http://127.0.0.1:3899$2"; }
listeners() { on "ss -H -lntu | awk '\$5 !~ /%(lo|tailscale0):/ {print \$1, \$5}' | sort; echo ---; systemctl --failed --no-legend"; }

# The state of the update work item $1 once it is final: its state, output and error.
outcome() {
  local id="$1" deadline=$((SECONDS + 240))
  while [ "$SECONDS" -lt "$deadline" ]; do
    result="$(admin GET /state | node -e '
      const state = JSON.parse(require("fs").readFileSync(0, "utf8"));
      const final = (state.results ?? []).filter((r) => r.workId === process.argv[1] && r.state !== "RUNNING").pop();
      if (final) console.log([final.state, final.output ?? "", final.error ?? ""].join("|"));' "$id")"
    if [ -n "$result" ]; then echo "$result"; return; fi
    sleep 2
  done
  fail "work item $id has no final result after 4 minutes"
}
live_version() { on '/usr/local/bin/fastploy-agent --version' | tr -d '\r'; }

[ "$(on 'uname -m' | tr -d '\r')" = x86_64 ] || fail "$server is not amd64"
[ -z "$(on 'ls /var/lib/fastploy /etc/systemd/system/fastploy-agent.service 2>/dev/null')" ] || fail "$server is not bare"
before="$(listeners)"

log "building the drill's control plane and four Agents"
public_key="$(node -e '
  const crypto = require("crypto");
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  require("fs").writeFileSync(process.argv[1], privateKey.export({ format: "pem", type: "pkcs8" }));
  console.log(Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString("base64"));' "$work/release-key.pem")"
build() {
  (cd "$agent" && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -o "$work/$1" \
    -ldflags "-s -w -X main.version=$2 -X github.com/fastploy/fastploy/agent/internal/release.drillPublicKey=$public_key" \
    ./cmd/fastploy-agent)
}
(cd "$agent" && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o "$work/dr5-control-plane" ./internal/update/testdata/dr5-control-plane)
build agent-0.62.0 0.62.0
build agent-0.63.0 0.63.0
build agent-0.65.0 0.65.0
cat > "$work/agent-0.64.0" <<'BROKEN'
#!/bin/sh
# A build that never confirms.
[ "$1" = --version ] && echo 0.64.0 && exit 0
exec sleep infinity
BROKEN
cp "$agent/internal/update/fastploy-agent-update@.service" "$agent/internal/update/fastploy-agent-update-boot.service" "$work/"
cat > "$work/fastploy-agent.service" <<'UNIT'
[Unit]
Description=Fastploy Agent (DR-5)
After=network-online.target
[Service]
ExecStart=/usr/local/bin/fastploy-agent run
# Signed requests are bound to the agents host; the stand-in control plane answers on loopback.
Environment=FASTPLOY_AGENTS_HOST=agents.drill.test
Restart=always
RestartSec=2
UNIT
tar -C "$work" -czf "$work/drill.tgz" dr5-control-plane agent-0.62.0 agent-0.63.0 agent-0.64.0 agent-0.65.0 \
  release-key.pem fastploy-agent.service fastploy-agent-update@.service fastploy-agent-update-boot.service

# remove_drill removes everything the drill added to the Server; it also runs when the drill fails, so the Server is
# bare for the next run.
remove_drill() {
  on 'bash -s' <<'CLEAN'
set -euo pipefail
systemctl stop fastploy-agent.service fastploy-dr5-control-plane.service 2>/dev/null || true
systemctl disable --quiet fastploy-agent-update-boot.service 2>/dev/null || true
systemctl reset-failed 'fastploy-agent-update@*' fastploy-agent.service fastploy-dr5-control-plane.service 2>/dev/null || true
rm -rf /opt/fastploy-dr5 /var/lib/fastploy /usr/local/bin/fastploy-agent /etc/systemd/system/fastploy-agent.service \
  '/etc/systemd/system/fastploy-agent-update@.service' /etc/systemd/system/fastploy-agent-update-boot.service
systemctl daemon-reload
CLEAN
}
trap 'log "the drill failed; removing what it added"; remove_drill || true; rm -rf "$work"' EXIT

log "installing Agent 0.62.0 and the stand-in control plane on $server"
on 'mkdir -p /opt/fastploy-dr5 && tar -C /opt/fastploy-dr5 -xzf -' < "$work/drill.tgz"
on 'bash -s' <<'SETUP'
set -euo pipefail
cd /opt/fastploy-dr5
for version in 0.62.0 0.63.0 0.64.0 0.65.0; do
  ./dr5-control-plane release /opt/fastploy-dr5/releases "$version" "agent-$version" release-key.pem
done
rm release-key.pem
install -m 0755 agent-0.62.0 /usr/local/bin/fastploy-agent
install -m 0644 fastploy-agent.service fastploy-agent-update@.service fastploy-agent-update-boot.service /etc/systemd/system/
./dr5-control-plane identity /var/lib/fastploy/identity
systemctl daemon-reload
systemctl enable --quiet fastploy-agent-update-boot.service
systemd-run --quiet --unit fastploy-dr5-control-plane /opt/fastploy-dr5/dr5-control-plane serve /opt/fastploy-dr5/releases
sleep 1
systemctl start fastploy-agent.service
SETUP
sleep 5
[ "$(live_version)" = 0.62.0 ] || fail "Agent 0.62.0 is not live"
state="$(admin GET /state)"
grep -q '"sessions":\["0.62.0"' <<<"$state" || fail "Agent 0.62.0 opened no session"

log "1. update to 0.63.0, which confirms through its session"
id="$(admin POST /update/0.63.0 | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).id)')"
started=$SECONDS
result="$(outcome "$id")"
log "   $result ($((SECONDS - started)) s)"
[ "$result" = "SUCCEEDED|Agent 0.63.0 confirmed through the session.|" ] || fail "update to 0.63.0: $result"
[ "$(live_version)" = 0.63.0 ] || fail "Agent 0.63.0 is not live"

log "2. update to 0.64.0, which never confirms"
id="$(admin POST /update/0.64.0 | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).id)')"
started=$SECONDS
result="$(outcome "$id")"
took=$((SECONDS - started))
log "   $result (${took} s)"
[ "$result" = "ROLLED_BACK||Agent 0.64.0 did not confirm within 90 seconds, so Agent 0.63.0 was restored." ] ||
  fail "update to 0.64.0: $result"
[ "$took" -ge 90 ] || fail "rolled back after $took s, before 90"
[ "$(live_version)" = 0.63.0 ] || fail "Agent 0.63.0 is not live again"
on 'journalctl -u fastploy-agent-update@0.64.0.service -o short-iso --no-pager | tail -n 6'

log "3. update to 0.65.0, whose sessions the control plane refuses"
admin POST /refuse/0.65.0 >/dev/null
id="$(admin POST /update/0.65.0 | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).id)')"
started=$SECONDS
result="$(outcome "$id")"
log "   $result ($((SECONDS - started)) s)"
[ "$result" = "SUCCEEDED|Agent 0.65.0 confirmed through HTTPS.|" ] || fail "update to 0.65.0: $result"
[ "$(live_version)" = 0.65.0 ] || fail "Agent 0.65.0 is not live"
state="$(admin GET /state)"
grep -q '"installed":\["0.65.0"\]' <<<"$state" || fail "the control plane did not hear POST /v1/installed"
grep -q '"sessions":\[[^]]*"0.65.0"' <<<"$state" && fail "Agent 0.65.0 opened a session the drill refuses"

log "removing everything the drill added"
remove_drill
trap 'rm -rf "$work"' EXIT
sleep 2
after="$(listeners)"
[ "$before" = "$after" ] || fail "$server differs from before the drill:
$(diff <(echo "$before") <(echo "$after") || true)"
log "PASS: DR-5 on $server: an update confirmed through the session, one that never confirmed rolled back at 90 s and reported ROLLED_BACK, one with its session refused confirmed over HTTPS; the Server back to bare"
