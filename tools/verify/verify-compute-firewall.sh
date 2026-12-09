#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
yarn tsx -e 'import { renderComputeFirewallRules } from "./src/server/compute/compute-firewall.utils"; process.stdout.write(renderComputeFirewallRules("10.200.1.1", "mesh0"));' > "$WORK/firewall.nft"
# All network namespaces and rules stay inside this disposable container.
docker run --rm --privileged --mount "type=bind,source=$WORK/firewall.nft,target=/rules.nft,readonly" \
    alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf sh -ec '
    apk add --no-cache nftables iproute2 python3 >/dev/null
    ip netns add trusted
    ip netns add public
    ip link add mesh0 type veth peer name trusted0
    ip link set trusted0 netns trusted
    ip addr add 10.200.1.1/24 dev mesh0
    ip link set mesh0 up
    ip netns exec trusted ip addr add 10.200.1.2/24 dev trusted0
    ip netns exec trusted ip link set trusted0 up
    ip link add public0 type veth peer name outside0
    ip link set outside0 netns public
    ip addr add 192.0.2.1/24 dev public0
    ip -6 addr add 2001:db8::1/64 dev public0 nodad
    ip link set public0 up
    ip netns exec public ip addr add 192.0.2.2/24 dev outside0
    ip netns exec public ip -6 addr add 2001:db8::2/64 dev outside0 nodad
    ip netns exec public ip link set outside0 up
    ip netns exec public ip route add 10.200.1.0/24 via 192.0.2.1
    python3 -c "import socket,time,threading; sockets=[]
for port in [80,6443,2379,2380,10250,30100]:
 s=socket.socket(); s.bind((\"0.0.0.0\",port)); s.listen(20); sockets.append(s)
 s=socket.socket(socket.AF_INET6); s.setsockopt(socket.IPPROTO_IPV6,socket.IPV6_V6ONLY,1); s.bind((\"::\",port)); s.listen(20); sockets.append(s)
u=socket.socket(socket.AF_INET,socket.SOCK_DGRAM); u.bind((\"0.0.0.0\",8472))
def echo():
 while True:
  data,addr=u.recvfrom(1024);u.sendto(data,addr)
threading.Thread(target=echo,daemon=True).start()
time.sleep(120)" &
    SERVER=$!
    trap "kill $SERVER 2>/dev/null || true" EXIT
    sleep 1
    probe() { ip netns exec "$1" python3 -c "import socket; s=socket.create_connection((\"$2\",int(\"$3\")),0.5);s.close()" >/dev/null 2>&1; }
    udp_probe() { ip netns exec "$1" python3 -c "import socket; s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);s.settimeout(0.5);s.sendto(b\"probe\",(\"$2\",8472));assert s.recv(1024)==b\"probe\"" >/dev/null 2>&1; }
    probe public 192.0.2.1 6443
    probe public 2001:db8::1 6443
    udp_probe public 192.0.2.1
    nft -c -f /rules.nft
    nft -f /rules.nft
    nft -f /rules.nft
    for PORT in 6443 2379 2380 10250 30100; do
        if probe public 192.0.2.1 "$PORT"; then echo "Public port $PORT leaked" >&2; exit 1; fi
        if probe public 2001:db8::1 "$PORT"; then echo "IPv6 public port $PORT leaked" >&2; exit 1; fi
        if probe public 10.200.1.1 "$PORT"; then echo "Untrusted interface reached private port $PORT" >&2; exit 1; fi
        probe trusted 10.200.1.1 "$PORT"
    done
    if udp_probe public 192.0.2.1; then echo "Public VXLAN port leaked" >&2; exit 1; fi
    udp_probe trusted 10.200.1.1
    probe public 192.0.2.1 80
    probe public 2001:db8::1 80
    nft delete table inet fastploy
    probe public 192.0.2.1 6443
    echo "Firewall enforcement passed: private peers allowed, IPv4/IPv6 public TCP and public VXLAN blocked, web unchanged, repeat apply and cleanup safe."
'
