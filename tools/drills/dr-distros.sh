#!/usr/bin/env bash
# The distro matrix: one Ubuntu release in a virtual machine that boots the release's own kernel, on this test bed.
#
#   tools/drills/dr-distros.sh <ubuntu/24.04 | ubuntu/26.04 | ubuntu/22.04>
#
# Run it on a test bed with virtual machine guests (test-bed.sh ci --vms), from a checkout with Go and Node; distros.yml
# runs it for each release every night. A supported release (agent/internal/preflight's ubuntuVersions) passes when, in
# a fresh guest of 75 GiB, 3 CPUs and 8 GiB of memory:
#
# - `fastploy-agent preflight` passes, its OS check naming the release;
# - the Agent's firewall table (install step 5) with a Standard lockdown is in place after a real reboot, loaded by
#   fastploy-firewall.service, and no unit failed during the boot;
# - the Agent's T1 tests (agent-tests.sh) pass on the release's kernel and userland: Fastploy's containerd and its
#   Replicas, the database engines, the volume filesystem with its snapshots, the mesh, the container network, the
#   firewall, and the boot recovery under real systemd.
#
# Any other release passes when the preflight refuses it with the OS check. The guest is destroyed at the end, also on
# failure.
set -euo pipefail

image="${1:?usage: dr-distros.sh <ubuntu/24.04 | ubuntu/26.04 | ubuntu/22.04>}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
version="${image#ubuntu/}"
guest="distro-${version/./}-${GITHUB_RUN_ID:-manual}"
work="$(mktemp -d)"

log() { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }
in_guest() { node "$here/guest.mjs" exec "$guest" -- "$@"; }
cleanup() {
  node "$here/guest.mjs" destroy "$guest" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

supported=false
grep -q "\"$version\"" <(sed -n '/^var ubuntuVersions/p' "$here/../../agent/internal/preflight/checks.go") && supported=true

log "building fastploy-agent for linux/amd64"
(cd "$here/../../agent" && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" \
  -o "$work/fastploy-agent" ./cmd/fastploy-agent)

log "booting a virtual machine of $image"
node "$here/guest.mjs" create "$guest" --bridge br-pub --image "$image" --vm --root-size 75GiB --cpus 3 \
  --memory 8GiB --job "${GITHUB_RUN_ID:-manual}"
incus file push --quiet --mode 0755 "$work/fastploy-agent" "$guest/usr/local/bin/fastploy-agent"
in_guest sh -c '. /etc/os-release && echo "$PRETTY_NAME, kernel $(uname -r)"'
# As on a Server someone just rented: cloud-init done where the image has it (2 is done with a recoverable error),
# every unit started, and the clock synchronized.
in_guest sh -c 'command -v cloud-init >/dev/null || exit 0; cloud-init status --wait >/dev/null 2>&1 || [ $? = 2 ] ||
  { cloud-init status --long; exit 1; }' || fail "cloud-init did not finish"
state="$(in_guest systemctl is-system-running --wait || true)"
[ "$state" = running ] || fail "the guest booted $state: $(in_guest systemctl list-units --state=failed --no-legend --plain)"
in_guest sh -c 'for _ in $(seq 1 60); do [ "$(timedatectl show --property=NTPSynchronized --value)" = yes ] && exit 0; sleep 5; done; exit 1' ||
  fail "the clock did not synchronize"
in_guest df -h /

log "preflight"
code=0
in_guest fastploy-agent preflight >"$work/preflight.json" || code=$?
python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); [print("    "+c["name"]+": "+c["value"]+("" if c["passed"] else ", "+c["refusal"])) for c in r["checks"]]' \
  "$work/preflight.json"
os_check="$(python3 -c 'import json,sys; c=[c for c in json.load(open(sys.argv[1]))["checks"] if c["name"]=="OS"][0]; print(c["passed"], c["value"])' "$work/preflight.json")"
if [ "$supported" = false ]; then
  [ "$code" = 1 ] && [ "$os_check" = "False ubuntu $version" ] || fail "the preflight did not refuse Ubuntu $version"
  log "PASS: the preflight refuses Ubuntu $version"
  exit 0
fi
[ "$os_check" = "True ubuntu $version" ] || fail "the OS check did not pass on Ubuntu $version"
[ "$code" = 0 ] || fail "the preflight refused this Server"

log "install step 3's packages, then the firewall table with a Standard lockdown, then a reboot"
packages="$(sed -n 's/^var packages = \[\]string{\(.*\)}$/\1/p' "$here/../../agent/internal/install/steps.go" | tr -d '",')"
[ -n "$packages" ] || fail "install step 3's packages were not found in agent/internal/install/steps.go"
# shellcheck disable=SC2086 # the package names are one word each
in_guest env DEBIAN_FRONTEND=noninteractive sh -c 'apt-get update -qq && apt-get install -y -qq --no-install-recommends "$@" >/dev/null' sh $packages
in_guest fastploy-agent firewall install
# --apply-security exits 0 when only part of the state applied; what did not is the result's error.
applied="$(in_guest fastploy-agent --apply-security <<'JSON'
{"revision":"distros","lockdown":"STANDARD","trustedInterfaces":[],"automaticUpdates":null,
 "rules":[{"protocol":"tcp","portStart":80,"portEnd":80,"source":""}],
 "blocking":{"addresses":[],"countries":[],"countryRangesHash":"","exempt":[]}}
JSON
)"
python3 -c 'import json,sys; r=json.loads(sys.argv[1]); sys.exit(r.get("error") or None)' "$applied" ||
  fail "the Standard lockdown did not apply"
boot_before="$(in_guest cat /proc/sys/kernel/random/boot_id)"
incus restart "$guest" --timeout 300
# Incus's agent in the guest answers once the guest has booted far enough to start it.
boot_after=""
for _ in $(seq 1 120); do
  boot_after="$(in_guest cat /proc/sys/kernel/random/boot_id 2>/dev/null)" && break
  sleep 5
done
[ -n "$boot_after" ] && [ "$boot_after" != "$boot_before" ] || fail "the guest did not come back from the reboot"
in_guest systemctl is-system-running --wait >/dev/null || true
in_guest systemctl is-active --quiet fastploy-firewall.service || fail "fastploy-firewall.service is not active after the reboot"
# The lockdown's inbound chain with its one rule, which only the security state puts in the table.
inbound="$(in_guest nft list chain inet fastploy inbound)" || fail "the lockdown is not loaded after the reboot"
grep -qE 'tcp dport 80 .*accept' <<<"$inbound" || fail "the lockdown lost its tcp 80 rule across the reboot: $inbound"
failed="$(in_guest systemctl list-units --state=failed --no-legend --plain)"
[ -z "$failed" ] || fail "units failed during the boot: $failed"
in_guest fastploy-agent firewall uninstall
log "the firewall came back with the boot, and no unit failed"

log "the Agent's T1 tests"
bash "$here/agent-tests.sh" "$guest"
log "PASS: Ubuntu $version"
