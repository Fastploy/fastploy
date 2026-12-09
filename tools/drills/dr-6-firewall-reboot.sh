#!/usr/bin/env bash
# The firewall reboot drill: a firewall reboot on a bare test-bed Server, with no control plane at all.
#
#   tools/drills/dr-6-firewall-reboot.sh <server> <prober>
#
# It installs the Agent's table (fastploy-agent firewall install, install step 5) with a kept security state whose
# Standard lockdown opens TCP 80 only (fastploy-agent --apply-security), and a stand-in for fastploy-containerd.service
# that listens on 80 and on a port no rule opens, 30501, and, as containerd's own unit does, requires
# fastploy-firewall.service without ordering itself after it; then it reboots <server>. It passes
# when, after the reboot, the table was loaded before the stand-in started, by the firewall unit's own ordering, and
# from <prober>, another machine on the internet, 30501 is refused while 80 answers. It then uninstalls everything,
# reboots again and checks the Server is back to what it was: the same listeners, nftables tables and
# /etc/nftables.conf, and no failed unit. Both machines are reached with `tailscale ssh root@<name>`; run it from a
# checkout with Go.
set -euo pipefail

server="${1:?usage: dr-6-firewall-reboot.sh <server> <prober>}"
prober="${2:?usage: dr-6-firewall-reboot.sh <server> <prober>}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

on() { local host="$1"; shift; timeout 120 tailscale ssh "root@$host" "$@"; }
log() { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }

# Whether the prober's TCP connection to the Server's public address is accepted (0), times out because the SYN was
# dropped (124), or is refused (1).
probe() { on "$prober" "timeout 3 bash -c '</dev/tcp/$address/$1' 2>/dev/null; echo \$?" | tr -d '\r'; }
expect_open() { [ "$(probe "$1")" = 0 ] || fail "port $1 does not answer from $prober"; log "port $1 answers from $prober"; }
expect_dropped() { [ "$(probe "$1")" = 124 ] || fail "port $1 is not dropped from $prober"; log "port $1 is dropped from $prober"; }

wait_back() {
  log "waiting for $server to come back"
  sleep 20
  for _ in $(seq 1 60); do
    if on "$server" 'systemctl is-system-running --wait >/dev/null 2>&1; true' 2>/dev/null; then
      log "$server is back: $(on "$server" 'uptime -p')"
      return
    fi
    sleep 5
  done
  fail "$server did not come back within 5 minutes"
}

# The listeners other machines can reach (Tailscale's own on tailscale0 take a new port at each boot), the nftables
# tables and the system's nftables configuration.
snapshot() {
  on "$server" "ss -H -lntu | awk '\$5 !~ /^(127\\.|\\[::1\\]|.*%(lo|tailscale0):)/ {print \$1, \$5}' | sort; echo ---; nft list tables | sort; echo ---; md5sum /etc/nftables.conf"
}

arch="$(on "$server" 'uname -m' | tr -d '\r')"
case "$arch" in x86_64) goarch=amd64 ;; aarch64) goarch=arm64 ;; *) fail "unsupported architecture $arch" ;; esac
log "building fastploy-agent for linux/$goarch"
(cd "$here/../../agent" && CGO_ENABLED=0 GOOS=linux GOARCH="$goarch" go build -trimpath -ldflags="-s -w" -o "$work/fastploy-agent" ./cmd/fastploy-agent)
address="$(on "$server" "ip -4 -o route get 1.1.1.1 | sed 's/.* src \\([0-9.]*\\).*/\\1/'" | tr -d '\r')"
log "$server's public address: $address"
[ -z "$(on "$server" 'ls /etc/fastploy /etc/systemd/system/fastploy-containerd.service 2>/dev/null')" ] ||
  fail "$server is not bare: /etc/fastploy or a fastploy-containerd unit exists"
before="$(snapshot)"

log "installing the Agent's table and the stand-in for containerd"
on "$server" 'cat > /usr/local/bin/fastploy-agent && chmod 0755 /usr/local/bin/fastploy-agent' < "$work/fastploy-agent"
on "$server" 'bash -s' <<'SETUP'
set -euo pipefail
mkdir -p /usr/local/lib/fastploy-dr6
cat > /usr/local/lib/fastploy-dr6/standin.py <<'PY'
import socket, time
sockets = []
for port in (80, 30501):
    s = socket.socket()
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind(("0.0.0.0", port))
    s.listen(16)
    sockets.append(s)
while True:
    time.sleep(3600)
PY
# Without the firewall first, to see the path open; containerd's own unit requires the firewall's.
cat > /etc/systemd/system/fastploy-containerd.service <<'UNIT'
[Unit]
Description=DR-6 stand-in for Fastploy's containerd
After=network-online.target
Wants=network-online.target
[Service]
# What the kernel held when containerd started.
ExecStartPre=/bin/sh -c 'nft list table inet fastploy > /run/dr6-table-at-containerd-start 2>&1 || true'
ExecStart=/usr/bin/python3 /usr/local/lib/fastploy-dr6/standin.py
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl start fastploy-containerd
SETUP
sleep 2
expect_open 30501
on "$server" 'bash -s' <<'INSTALL'
set -euo pipefail
/usr/local/bin/fastploy-agent firewall install
# The lockdown is what keeps a port no rule opens closed: there is no public port range.
/usr/local/bin/fastploy-agent --apply-security > /dev/null <<'JSON'
{"revision":"dr6","lockdown":"STANDARD","trustedInterfaces":[],"automaticUpdates":null,
 "rules":[{"protocol":"tcp","portStart":80,"portEnd":80,"source":""}],
 "blocking":{"addresses":[],"countries":[],"countryRangesHash":"","exempt":[]}}
JSON
sed -i 's/^Wants=network-online.target$/&\nRequires=fastploy-firewall.service/' /etc/systemd/system/fastploy-containerd.service
systemctl daemon-reload
systemctl enable fastploy-containerd >/dev/null 2>&1
systemctl restart fastploy-containerd
INSTALL
sleep 2
expect_open 80
expect_dropped 30501

log "rebooting $server"
on "$server" 'systemctl reboot' || true
wait_back
on "$server" 'bash -s' <<'CHECK' || fail "the table was not loaded before containerd"
set -euo pipefail
systemctl is-active --quiet fastploy-firewall.service
systemctl is-active --quiet fastploy-containerd.service
grep -q 'chain protect_ports' /run/dr6-table-at-containerd-start
firewall="$(systemctl show -P ExecMainExitTimestampMonotonic fastploy-firewall.service)"
containerd="$(systemctl show -P ExecMainStartTimestampMonotonic fastploy-containerd.service)"
[ "$firewall" -gt 0 ] && [ "$firewall" -lt "$containerd" ]
echo "firewall loaded at ${firewall}us, containerd started at ${containerd}us after boot"
journalctl -b -o short-monotonic -u fastploy-firewall.service -u fastploy-containerd.service --no-pager | head -20
CHECK
expect_open 80
expect_dropped 30501

log "removing everything the drill added"
on "$server" 'bash -s' <<'CLEAN'
set -euo pipefail
systemctl disable --now fastploy-containerd.service >/dev/null 2>&1
/usr/local/bin/fastploy-agent firewall uninstall
rm -rf /etc/systemd/system/fastploy-containerd.service /usr/local/lib/fastploy-dr6 /usr/local/bin/fastploy-agent \
  /run/dr6-table-at-containerd-start
rmdir /etc/fastploy 2>/dev/null || true
systemctl daemon-reload
CLEAN
log "rebooting $server bare"
on "$server" 'systemctl reboot' || true
wait_back
after="$(snapshot)"
[ "$before" = "$after" ] || fail "$server differs from before the drill:
$(diff <(echo "$before") <(echo "$after") || true)"
[ -z "$(on "$server" 'systemctl --failed --no-legend' | tr -d '\r')" ] || fail "a unit failed after the bare reboot"
log "PASS: DR-6 on $server: the table loaded before containerd after a reboot with no control plane; a port no rule opens dropped from $prober, 80 answering; the Server back to bare afterwards"
