#!/usr/bin/env bash
# The proxy's drill on a bare test-bed Server, under real systemd and with a
# real certificate:
#
#   zeeli-vault run -- tools/drills/dr-proxy.sh <server>
#
# It builds the Agent, fastploy-proxy and the stand-in control plane (agent/internal/runtime/testdata/runtime-drill)
# for linux/amd64 and copies them to the Server, puts fastploy-proxy where the Server bundle does and runs install step
# 10's code, which writes and starts fastploy-proxy.service, and runs `fastploy-agent run` as a transient unit with a
# small origin on the Server's loopback. On this machine the real control plane, on a throwaway PostgreSQL with every
# migration (tools/drills/dr-proxy-control-plane.ts), seeds a Compute with that Server and a Route to that origin,
# orders the Compute's wildcard certificate from Let's Encrypt over the acme-dns delegation in the platform zone, and
# builds the Server's proxy.config, the key sealed to the Server's sealing key. The stand-in sends the document through
# the session. Then it checks: the Agent applies it; the Route answers over HTTPS with that certificate, on the Server
# and from here at its public address; port 80 redirects to HTTPS; the proxy's statistics come through the gateway; a
# proxy restart, and the certificates lost as a reboot loses /run, still serve HTTPS. Last, it removes everything it
# added, on the Server and in DNS. It needs Docker, Go, Node and the platform domain's settings (FP_PLATFORM_DOMAIN,
# FP_CLOUDFLARE_ZONE_ID, FP_CLOUDFLARE_DNS_API_TOKEN_FILE, FP_ENCRYPTION_KEY); the Server is reached with
# `tailscale ssh root@<server>`.
set -euo pipefail

server="${1:?usage: dr-proxy.sh <server>}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../.." && pwd)"
work="$(mktemp -d)"
on() { timeout 600 tailscale ssh "root@$server" "$@"; }
log() { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }
pass() { log "PASS: $*"; }
: "${FP_CLOUDFLARE_DNS_API_TOKEN_FILE:?set FP_CLOUDFLARE_DNS_API_TOKEN_FILE}"
export FP_CLOUDFLARE_DNS_API_TOKEN_FILE

[ "$(on 'uname -m' | tr -d '\r')" = x86_64 ] || fail "$server is not amd64"
# Bare: nothing of Fastploy's, and no other drill under way, whose Agent would share the Server's paths.
[ -z "$(on 'ls /var/lib/fastploy /etc/systemd/system/fastploy-proxy.service 2>/dev/null; pgrep -x fastploy-agent; systemctl list-units --no-legend "dr-*" 2>/dev/null')" ] ||
  fail "$server is not bare, or another drill runs on it"
public="$(on 'curl -fsS -4 --max-time 10 https://1.1.1.1/cdn-cgi/trace' | sed -n 's/^ip=//p' | tr -d '\r')"
[ -n "$public" ] || fail "$server has no public IPv4 address"

database=""
cleanup() {
  log "cleaning up"
  on 'bash -s' <<'REMOTE' || true
systemctl stop dr-proxy-agent dr-proxy-cp dr-proxy-origin 2>/dev/null
/root/dr-proxy/drill uninstall-proxy
rm -rf /var/lib/fastploy /usr/local/bin/fastploy-agent /root/dr-proxy
systemctl --failed --no-legend
REMOTE
  if [ -n "$database" ]; then
    (cd "$root" && DATABASE_URL="$database" yarn tsx tools/drills/dr-proxy-control-plane.ts cleanup) || true
    docker rm -f dr-proxy-postgres >/dev/null 2>&1 || true
  fi
  rm -rf "$work"
}
trap cleanup EXIT

log "building the Agent, fastploy-proxy and the stand-in control plane for linux/amd64"
(cd "$root/agent" && GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o "$work/fastploy-agent" ./cmd/fastploy-agent &&
  GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o "$work/drill" ./internal/runtime/testdata/runtime-drill)
(cd "$root/proxy" && GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o "$work/fastploy-proxy" ./cmd/fastploy-proxy)
tar -C "$work" -czf - fastploy-agent drill fastploy-proxy |
  on 'rm -rf /root/dr-proxy && mkdir -p /root/dr-proxy/www && tar -C /root/dr-proxy -xzf -'

on 'bash -s' <<'REMOTE'
set -euo pipefail
cd /root/dr-proxy
install -m 0755 fastploy-agent /usr/local/bin/fastploy-agent
echo "hello from $(hostname) through fastploy-proxy" > www/index.html
systemd-run --unit dr-proxy-origin --collect python3 -m http.server 8080 --bind 127.0.0.1 --directory /root/dr-proxy/www
./drill identity /root/dr-proxy/identity
./drill install-proxy /root/dr-proxy/fastploy-proxy
systemd-run --unit dr-proxy-cp --collect /root/dr-proxy/drill serve
sleep 1
systemd-run --unit dr-proxy-agent --collect -E FASTPLOY_IDENTITY_DIR=/root/dr-proxy/identity \
  -E FASTPLOY_JOURNAL_DIR=/root/dr-proxy/journal -E FASTPLOY_AGENTS_HOST=agents.drill.test /usr/local/bin/fastploy-agent run
for _ in $(seq 60); do [[ "$(curl -fsS http://127.0.0.1:3899/state)" =~ \"sessions\":[1-9] ]] && break; sleep 1; done
REMOTE
on 'systemctl is-active --quiet fastploy-proxy' || fail "fastploy-proxy.service is not active"
pass "install step 10: fastploy-proxy.service runs on $server, from the binary the Server bundle puts in place"
[[ "$(on 'journalctl -u dr-proxy-cp --no-pager')" =~ capabilities=[^$'\n']*proxy ]] || fail "the Agent's hello does not name proxy"
pass "the Agent's hello names the proxy capability"

sealing="$(on '/root/dr-proxy/drill sealing-key /root/dr-proxy/identity' | tr -d '\r')"
docker run -d --rm --name dr-proxy-postgres -e POSTGRES_PASSWORD=drill -p 127.0.0.1::5432 \
  postgres:19.0-alpine3.24 >/dev/null
port="$(docker port dr-proxy-postgres 5432/tcp | head -1 | sed 's/.*://')"
database="postgresql://postgres:drill@127.0.0.1:$port/postgres"
for _ in $(seq 30); do docker exec dr-proxy-postgres pg_isready -q && break; sleep 1; done
(cd "$root" && DATABASE_URL="$database" yarn prisma migrate deploy >/dev/null)
log "ordering the certificate and building the proxy document with the control plane's code"
(cd "$root" && DATABASE_URL="$database" yarn tsx tools/drills/dr-proxy-control-plane.ts plan "$sealing" "$server" \
  127.0.0.1 "$public" "$work/proxy.json") | tee "$work/plan.log"
hostname="$(tail -1 "$work/plan.log")"
pass "the control plane issued a Let's Encrypt certificate over the delegation and built the document"

on 'cat > /root/dr-proxy/proxy.json' < "$work/proxy.json"
on '/root/dr-proxy/drill proxy /root/dr-proxy/proxy.json' >/dev/null
for _ in $(seq 60); do
  [[ "$(on 'curl -fsS http://127.0.0.1:3899/state')" == *'"output":"Proxy revision'* ]] && break
  sleep 1
done
on 'curl -fsS http://127.0.0.1:3899/state' | grep -o '"output":"Proxy revision[^"]*"' || fail "the Agent did not apply the document"
pass "the Agent applied the proxy document"

answer="$(on "curl -fsS --max-time 10 --resolve $hostname:443:127.0.0.1 https://$hostname/")"
[[ "$answer" == *"through fastploy-proxy"* ]] || fail "HTTPS on the Server answered: $answer"
pass "HTTPS on the Server: $answer"
issuer="$(on "echo | openssl s_client -connect 127.0.0.1:443 -servername $hostname 2>/dev/null | openssl x509 -noout -issuer -subject -enddate -ext subjectAltName" | tr -d '\r')"
[[ "$issuer" == *"Let's Encrypt"* ]] || fail "the certificate served: $issuer"
pass "the certificate served: $(echo "$issuer" | tr '\n' ' ')"
redirect="$(on "curl -sS -o /dev/null -w '%{http_code} %{redirect_url}' --resolve $hostname:80:127.0.0.1 http://$hostname/")"
[[ "$redirect" == 30[18]\ https://"$hostname"/* ]] || fail "port 80 answered $redirect"
pass "port 80 redirects to HTTPS: $redirect"
public_answer="$(curl -fsS --max-time 15 --resolve "$hostname:443:$public" "https://$hostname/")" ||
  fail "HTTPS from outside, at $public, did not answer"
pass "HTTPS from outside at $public, verified against the system's trust store: $public_answer"
for _ in $(seq 60); do [[ $'\n'"$(dig +short "$hostname" @1.1.1.1)"$'\n' == *$'\n'"$public"$'\n'* ]] && break; sleep 2; done
dns_answer="$(curl -fsS --max-time 15 "https://$hostname/")" || fail "https://$hostname/ through public DNS did not answer"
pass "https://$hostname/ through public DNS: $dns_answer"
stats="$(on '/root/dr-proxy/drill get v1/proxy/stats')"
[[ "$stats" == *"{"* ]] || fail "the proxy's statistics: $stats"
pass "the proxy's statistics through the gateway: $(echo "$stats" | head -c 300)"

on 'systemctl restart fastploy-proxy'
sleep 2
answer="$(on "curl -fsS --max-time 10 --resolve $hostname:443:127.0.0.1 https://$hostname/")" || fail "no HTTPS after a restart"
pass "a proxy restart serves HTTPS from its saved state: $answer"
on 'rm -rf /run/fastploy-proxy/certs && systemctl restart fastploy-proxy'
for _ in $(seq 30); do
  on "curl -fsS --max-time 5 --resolve $hostname:443:127.0.0.1 https://$hostname/" >/dev/null 2>&1 && break
  sleep 1
done
on "curl -fsS --max-time 5 --resolve $hostname:443:127.0.0.1 https://$hostname/" >/dev/null ||
  fail "no HTTPS once the certificates were gone"
pass "with its certificates gone as after a reboot, the Agent writes them again and HTTPS comes back"
