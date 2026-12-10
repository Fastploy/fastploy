#!/usr/bin/env bash
# The container proof of a Server's firewall: the Agent's one table, `inet fastploy` (agent/internal/firewall).
# It builds the Agent for Linux and drives its own subcommands, as
# install step 5, fastploy-firewall.service, nftables.service and the security work run them.
set -euo pipefail
cd "$(dirname "$0")/../.."
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
case "$(docker info -f '{{.Architecture}}')" in
  x86_64 | amd64) goarch=amd64 ;;
  aarch64 | arm64) goarch=arm64 ;;
  *) echo "unsupported Docker architecture" >&2; exit 1 ;;
esac
(cd agent && CGO_ENABLED=0 GOOS=linux GOARCH="$goarch" go build -trimpath -ldflags="-s -w" -o "$WORK/fastploy-agent" ./cmd/fastploy-agent)
# Every file, rule and network namespace below belongs to this disposable container.
# No host network, cgroup or VM mount is used.
docker run --rm -i --privileged --mount "type=bind,source=$WORK,target=/proof,readonly" \
    ubuntu:26.04@sha256:cd21a4f68a617580279d4b091cb18e3af9fa8a87500665f0ae5f7f757d17d367 bash -se <<'CONTAINER'
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update >/dev/null
apt-get install -y --no-install-recommends nftables iproute2 python3 systemd >/dev/null
dpkg-query -W nftables systemd
install -m 0755 /proof/fastploy-agent /usr/local/bin/fastploy-agent
cp -p /etc/nftables.conf /tmp/distro-nftables.conf
# PID 1 is not systemd here. The stand-in records every call, and starts the firewall's unit the way systemd would,
# by running its ExecStart.
cat >/usr/local/bin/systemctl <<'SYSTEMCTL'
#!/bin/sh
printf '%s\n' "$*" >> /tmp/systemctl.log
case "$*" in
  'enable --now fastploy-firewall.service') exec /usr/local/bin/fastploy-agent boot firewall ;;
  *) exit 0 ;;
esac
SYSTEMCTL
chmod +x /usr/local/bin/systemctl
# The Server's public interface faces a visitor's namespace; wg0, a veth standing in for WireGuard, faces another
# Server's; fpc1 is a container's routed veth.
ip netns add public
ip link add public0 type veth peer name outside0
ip link set outside0 netns public
ip addr add 192.0.2.1/24 dev public0
ip link set public0 up
ip netns exec public ip addr add 192.0.2.2/24 dev outside0
ip netns exec public ip link set outside0 up
ip netns add mesh
ip link add wg0 type veth peer name peer0
ip link set peer0 netns mesh
ip addr add 10.192.37.1/24 dev wg0
ip link set wg0 up
ip netns exec mesh ip addr add 10.192.37.2/24 dev peer0
ip netns exec mesh ip link set peer0 up
ip netns add container
ip link add fpc1 type veth peer name eth0 netns container
ip addr add 10.42.0.1/24 dev fpc1
ip link set fpc1 up
ip netns exec container ip addr add 10.42.0.5/24 dev eth0
ip netns exec container ip link set eth0 up
ip netns exec container ip route add default via 10.42.0.1
nft 'add table inet unrelated'
nft 'add set inet unrelated preserved { type ipv4_addr; elements = { 198.18.0.77 }; }'
python3 -c 'import socket,time; sockets=[]
for port in [80,8080,30500,30501]:
 s=socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind(("0.0.0.0",port)); s.listen(100); sockets.append(s)
time.sleep(600)' &
SERVER=$!
trap 'kill "$SERVER" 2>/dev/null || true' EXIT
sleep 1
reach() { ip netns exec "$1" python3 -c "import socket;s=socket.create_connection(('$2',$3),0.3);s.close()" >/dev/null 2>&1; }
open_from() { reach "$1" "$2" "$3" || { echo "$1 cannot reach $2:$3" >&2; exit 1; }; }
closed_from() { if reach "$1" "$2" "$3"; then echo "$1 reaches $2:$3" >&2; exit 1; fi; }
unrelated() { nft list set inet unrelated preserved | grep 198.18.0.77 >/dev/null; }
# Without a lockdown nothing closes a port the Server listens on: there is no public port range.
protected() {
  open_from public 192.0.2.1 80
  open_from mesh 10.192.37.1 30501
  open_from container 192.0.2.1 30501
  unrelated
}
no_restarts() {
  if grep -Eq '(^| )(restart|reload|try-reload-or-restart|start|stop)( |$)' /tmp/systemctl.log; then
    echo 'A firewall change restarted or reloaded a unit:' >&2; cat /tmp/systemctl.log >&2; exit 1
  fi
}
open_from public 192.0.2.1 30501

# Install step 5, then a repair: the same table and files, and nothing restarted.
fastploy-agent firewall install
protected
open_from public 192.0.2.1 8080
cmp /tmp/distro-nftables.conf /etc/fastploy/nftables.conf.before-fastploy
if grep -q '^flush ruleset' /etc/nftables.conf; then echo 'Distro global flush retained' >&2; exit 1; fi
cp /etc/fastploy/firewall.nft /tmp/first.nft
fastploy-agent firewall install
protected
cmp /tmp/first.nft /etc/fastploy/firewall.nft
no_restarts
printf '[Unit]\nDescription=Disposable proof unit\nRequires=fastploy-firewall.service\n[Service]\nExecStart=/usr/bin/true\n' \
  > /etc/systemd/system/fastploy-containerd.service
systemd-analyze verify --man=no nftables.service fastploy-firewall.service fastploy-containerd.service
python3 - <<'PY'
from pathlib import Path
unit=Path('/etc/systemd/system/nftables.service.d/10-fastploy-firewall.conf').read_text()
assert 'ExecStart=\nExecStart=/usr/local/bin/fastploy-agent boot nftables' in unit
assert 'ExecReload=\nExecReload=/usr/local/bin/fastploy-agent boot nftables' in unit
assert unit.rstrip().endswith('ExecStop=')
firewall=Path('/etc/systemd/system/fastploy-firewall.service').read_text()
assert 'Before=network-pre.target fastploy-containerd.service' in firewall
assert 'ExecStart=/usr/local/bin/fastploy-agent boot firewall' in firewall
dropins=sorted(str(path) for path in Path('/etc/systemd/system').glob('*.service.d/*'))
assert dropins == ['/etc/systemd/system/nftables.service.d/10-fastploy-firewall.conf'], dropins
PY
rm /etc/systemd/system/fastploy-containerd.service

# The security work's lockdown, through the transient mode the Agent runs it in: rule changes are one nft -f of the
# whole table, never a unit restart.
: > /tmp/systemctl.log
cat >/tmp/desired.json <<'JSON'
{"revision":"r1","lockdown":"STANDARD","trustedInterfaces":[],"automaticUpdates":null,
 "rules":[{"protocol":"tcp","portStart":80,"portEnd":80,"source":""},
          {"protocol":"udp","portStart":51820,"portEnd":51820,"source":""},
          {"protocol":"tcp","portStart":30500,"portEnd":30500,"source":""}],
 "blocking":{"addresses":[],"countries":[],"countryRangesHash":"","exempt":[]}}
JSON
fastploy-agent --apply-security < /tmp/desired.json > /tmp/applied.json
if grep -q '"error":"[^"]*firewall:' /tmp/applied.json; then cat /tmp/applied.json >&2; exit 1; fi
protected
closed_from public 192.0.2.1 8080
closed_from public 192.0.2.1 30501
open_from public 192.0.2.1 30500
open_from mesh 10.192.37.1 8080
open_from container 192.0.2.1 8080
nft list chain inet fastploy inbound >/dev/null
no_restarts
filtering() { fastploy-agent --security-report | python3 -c 'import json,sys; print(json.load(sys.stdin)["firewall"]["filtering"])'; }
[ "$(filtering)" = True ] || { echo 'The security report misses the lockdown' >&2; exit 1; }
# The lockdown off: no chain of its own stays behind, and its rules still publish their public ports.
sed 's/"STANDARD"/"OFF"/; s/"r1"/"r2"/' /tmp/desired.json | fastploy-agent --apply-security > /tmp/applied.json
if nft list chain inet fastploy inbound >/dev/null 2>&1; then echo 'The lockdown chain stayed' >&2; exit 1; fi
open_from public 192.0.2.1 8080
open_from public 192.0.2.1 30500
protected
[ "$(filtering)" = False ] || { echo 'The security report sees a lockdown that is off' >&2; exit 1; }
# Fenced: web traffic closes on public interfaces (and the App public ports' translated ports, which the Go tests
# cover); the mesh and the containers still reach it.
fastploy-agent --fence
closed_from public 192.0.2.1 80
open_from mesh 10.192.37.1 80
open_from container 192.0.2.1 80
protected_fenced() { closed_from public 192.0.2.1 80; open_from mesh 10.192.37.1 80; unrelated; }
protected_fenced
no_restarts
grep -q '"fenced":true' /etc/fastploy/firewall.json
# The listing the running Agent compares the live table with.
nft -s -t list table inet fastploy | sed 's/[[:space:]]*# count [0-9]*$//' | cmp - /etc/fastploy/firewall.live

# nftables.service's start, reload and restart run the Agent's check and load the system's rules with the table.
for operation in start reload restart reload; do
  fastploy-agent boot nftables
  protected_fenced
  closed_from public 192.0.2.1 80
  echo "Verified $operation command: protection and unrelated table preserved"
done
# A failed batch must leave the previous live rules intact.
printf '\ninvalid-nft-command\n' >> /etc/nftables.conf
if fastploy-agent boot nftables >/dev/null 2>&1; then echo 'Invalid reload succeeded' >&2; exit 1; fi
protected_fenced
sed -i '/invalid-nft-command/d' /etc/nftables.conf
# A fresh namespace models the empty kernel ruleset at boot: the unit's command and nftables.service's both load it.
ip netns add reboot
ip netns exec reboot fastploy-agent boot firewall
ip netns exec reboot nft list table inet fastploy | grep 'tcp dport { 80, 443' >/dev/null
ip netns add reboot2
ip netns exec reboot2 nft -f /etc/fastploy/nftables-system.nft
ip netns exec reboot2 nft list table inet fastploy >/dev/null

# Literal absolute includes are traversed recursively, including globs.
cp /etc/nftables.conf /tmp/scoped-config
mkdir -p /etc/nftables-proof
printf 'add table inet operator_note { comment "flush ruleset"; }\n' >> /etc/nftables.conf
printf 'include "/etc/nftables-proof/outer.nft"\n' >> /etc/nftables.conf
printf 'include "/etc/nftables-proof/inner-*.nft"\n' > /etc/nftables-proof/outer.nft
printf 'add table inet operator\nadd chain inet operator input\nadd rule inet operator input counter comment "flush ruleset"\n' > /etc/nftables-proof/inner-policy.nft
fastploy-agent firewall install
fastploy-agent boot nftables
protected_fenced
nft list table inet operator >/dev/null
for nested_flush in 'flush ruleset' 'flush\nruleset' 'flu\\\nsh ruleset'; do
  printf '%b\n' "$nested_flush" > /etc/nftables-proof/inner-policy.nft
  if fastploy-agent firewall install >/tmp/rejected-include.log 2>&1; then echo 'Nested global flush accepted' >&2; exit 1; fi
  grep -q 'unsafe nftables policy' /tmp/rejected-include.log
  if fastploy-agent boot nftables >/tmp/rejected-reload.log 2>&1; then echo 'Nested global flush accepted on reload' >&2; exit 1; fi
  grep -q 'unsafe nftables policy' /tmp/rejected-reload.log
  protected_fenced
  nft list table inet operator >/dev/null
done
printf 'include "relative-policy.nft"\n' > /etc/nftables-proof/inner-policy.nft
if fastploy-agent firewall install >/tmp/rejected-relative.log 2>&1; then echo 'Unresolvable relative include accepted' >&2; exit 1; fi
grep -q 'literal absolute include' /tmp/rejected-relative.log
protected_fenced
cp /tmp/scoped-config /etc/nftables.conf

# Uninstalling preserves an operator edit instead of restoring over it, and every other owner's table.
printf '\n# Operator edit after installation\n' >> /etc/nftables.conf
cp /etc/nftables.conf /tmp/operator-config
fastploy-agent firewall uninstall
cmp /tmp/operator-config /etc/nftables.conf
unrelated
if nft list table inet fastploy >/dev/null 2>&1; then echo 'The table stayed' >&2; exit 1; fi
for file in /etc/systemd/system/nftables.service.d/10-fastploy-firewall.conf /etc/systemd/system/fastploy-firewall.service \
    /etc/fastploy/firewall.nft /etc/fastploy/firewall.json /etc/fastploy/firewall.live \
    /etc/fastploy/nftables-system.nft /etc/fastploy/nftables.conf.before-fastploy; do
  [ ! -e "$file" ] || { echo "Uninstall left $file" >&2; exit 1; }
done
open_from public 192.0.2.1 30501
# A customized global-flush configuration is rejected before touching live rules or its file.
cp /tmp/distro-nftables.conf /etc/nftables.conf
printf '\n# Customized operator firewall\n' >> /etc/nftables.conf
cp /etc/nftables.conf /tmp/custom-config
if fastploy-agent firewall install >/tmp/rejected-install.log 2>&1; then echo 'Custom global flush was accepted' >&2; exit 1; fi
grep -q 'unsafe nftables policy' /tmp/rejected-install.log
cmp /tmp/custom-config /etc/nftables.conf
unrelated
if nft list table inet fastploy >/dev/null 2>&1; then echo 'A refused install loaded the table' >&2; exit 1; fi
# A fresh install followed by an unchanged uninstall restores the original distro configuration, and installing again
# afterwards works.
cp /tmp/distro-nftables.conf /etc/nftables.conf
fastploy-agent firewall install
fastploy-agent firewall uninstall
cmp /tmp/distro-nftables.conf /etc/nftables.conf
unrelated
fastploy-agent firewall install
protected
fastploy-agent firewall uninstall
cmp /tmp/distro-nftables.conf /etc/nftables.conf
echo 'PASS: the Agent table on Ubuntu 26.04: install and repair; lockdown, App public ports and the lockdown off through --apply-security; the fenced profile; changes without unit restarts; nftables.service start/reload; failed reload; empty-kernel boot; unrelated table preservation; custom-policy and nested-flush rejection; uninstall with conditional restoration and reinstall.'
echo 'Scope: commands and systemd unit validation in an isolated container; no VM reboot or live systemd daemon was invoked (DR-6 reboots a bare Server).'
CONTAINER
