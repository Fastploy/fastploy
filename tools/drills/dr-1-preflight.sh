#!/usr/bin/env bash
# The preflight drill, in Incus guests: `fastploy-agent preflight` on each variant of root and device.
#
#   tools/drills/dr-1-preflight.sh <runner>
#
# On <runner>, the test bed's drill runner (test-bed-1), it creates one Incus guest per variant: roots of
# 40 GB, 80 GB and 500 GB (thin), an XFS root, the Builds role on 80 GB, a named device, empty and then holding a
# filesystem, and a Server running Docker. In each it runs `fastploy-agent preflight` and checks the outcome: the 40 GB
# root refuses loop mode with the computed shortfall; 80 GB and 500 GB pass with the computed loop file; the Builds role
# keeps 40 GiB; the named device passes empty and is refused with a filesystem unless --wipe-volume-device; Docker with
# its defaults passes, and is refused while an interface's address or another routing table's route lies inside
# 10.42.0.0/16, and once its address pools overlap it; beside that Docker, install, a second install, repair and
# uninstall run on a named device (the installer's TestStepsOnARealServer) and Docker keeps running. In the 80 GB
# guest it then runs the preflight's drill tests: the fsync measurement against fio's (within 20%) and loop mode refused
# on a real btrfs filesystem. Every guest is destroyed at the end, also on failure. Run it from a checkout with Go; the
# runner is reached with `tailscale ssh root@<runner>`.
set -euo pipefail

runner="${1:?usage: dr-1-preflight.sh <runner>}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
remote=/root/dr-1-preflight
guests=()

on() { timeout 1800 tailscale ssh "root@$runner" "$@"; }
log() { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }
guest() { on "export PATH=/opt/fastploy-drill/node/bin:\$PATH; cd $remote && node drills/guest.mjs $*"; }
cleanup() {
  [ "${#guests[@]}" -eq 0 ] || guest destroy "${guests[@]}" >/dev/null 2>&1 || true
  on "rm -rf $remote" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

log "building fastploy-agent and the preflight's drill tests for linux/amd64"
(cd "$here/../../agent" &&
  CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o "$work/fastploy-agent" ./cmd/fastploy-agent &&
  CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go test -c -tags drill -o "$work/preflight.test" ./internal/preflight &&
  CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go test -c -tags integration -o "$work/install.test" ./internal/install)
mkdir "$work/drills"
cp "$here"/{guest,host,net}.mjs "$work/drills/"
tar -C "$work" -czf - fastploy-agent preflight.test install.test drills | on "rm -rf $remote && mkdir -p $remote && tar -xzf - -C $remote"

# create <name> <create options>: a guest with the Agent in it.
create() {
  local name="$1"; shift
  guests+=("$name")
  guest create "$name" --bridge br-pub --job dr-1-preflight --cpus 2 --memory 4GiB "$@" >/dev/null
  on "incus file push --quiet --mode 0755 $remote/fastploy-agent $name/usr/local/bin/fastploy-agent"
}

# preflight <name> <expected exit> <expected text> [flags]: the report's refusals, or its loop file, as one line each.
preflight() {
  local name="$1" status="$2" expected="$3"; shift 3
  local output code=0
  output="$(guest exec "$name" -- fastploy-agent preflight "$@")" || code=$?
  local summary
  summary="$(printf '%s' "$output" | python3 -c 'import json,sys; r=json.load(sys.stdin); print("\n".join(c["name"]+": "+c["value"]+(", "+c["refusal"] if not c["passed"] else "") for c in r["checks"]))')"
  printf '%s\n' "$summary" | sed "s/^/    [$name] /"
  [ "$code" = "$status" ] || fail "$name: preflight exited $code, expected $status"
  grep -qF -- "$expected" <<<"$summary" || fail "$name: no \"$expected\" in the report"
}

log "40 GB root (37 GiB): loop mode is refused with the computed shortfall"
create dr1-40 --root-size 37GiB
preflight dr1-40 1 "short of the 20 GiB loop mode needs"

log "80 GB root (75 GiB): loop mode passes, and keeps 40 GiB with the Builds role"
create dr1-80 --root-size 75GiB
preflight dr1-80 0 "reserve 20.0 GiB, loop file"
preflight dr1-80 0 "reserve 40.0 GiB with the Builds role" --builds

log "500 GB root (466 GiB, thin): a 25% reserve"
create dr1-500 --root-size 466GiB
preflight dr1-500 0 "Loop file: root 4"

log "an XFS root passes loop mode"
create dr1-xfs --root-size 75GiB --root-fs xfs
preflight dr1-xfs 0 "Loop file: root"

log "a named device: empty passes; holding a filesystem is refused unless it may be wiped"
create dr1-dev --root-size 37GiB --device 30GiB
device=/dev/disk/by-id/fastploy-drill-dev
preflight dr1-dev 0 "Volume device: $device, 30.0 GiB, empty" --volume-device "$device"
guest exec dr1-dev -- sh -c "'apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq e2fsprogs >/dev/null && mkfs.ext4 -q -F $device'"
preflight dr1-dev 1 "holds ext4, erase it with --wipe-volume-device" --volume-device "$device"
preflight dr1-dev 0 "holds ext4, to be erased" --volume-device "$device" --wipe-volume-device
preflight dr1-dev 1 "name it by its /dev/disk/by-id/ path" --volume-device /dev/sda

log "a Server running Docker passes (ADR 0034 decision 13), unless its address pools overlap the container network"
create dr1-docker --root-size 75GiB
guest exec dr1-docker -- sh -c "'apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq docker.io >/dev/null && systemctl is-active --quiet docker'"
preflight dr1-docker 0 "Container runtimes: Docker (/var/lib/docker"

log "an interface whose address is inside the container network, or a route in another table over it, is refused"
# A VPN-like interface 10.42.0.5/8, whose wider subnet route alone would pass, then a route policy routing consults
# before the main table.
guest exec dr1-docker -- sh -c "'ip link add fpdrill type dummy && ip addr add 10.42.0.5/8 dev fpdrill && ip link set fpdrill up'"
preflight dr1-docker 1 "address 10.42.0.5 on fpdrill in table local"
guest exec dr1-docker -- sh -c "'ip link del fpdrill && ip link add fpdrill type dummy && ip link set fpdrill up && ip route add 10.42.8.0/24 dev fpdrill table 52'"
preflight dr1-docker 1 "route 10.42.8.0/24 on fpdrill in table 52"
guest exec dr1-docker -- ip link del fpdrill
preflight dr1-docker 0 "Addresses: 10.42.0.0/16 is free"

log "install, a second install, repair and uninstall beside Docker, which keeps running"
guest exec dr1-docker -- sh -c "'DEBIAN_FRONTEND=noninteractive apt-get install -y -qq e2fsprogs >/dev/null'"
guest exec-test dr1-docker "$remote/install.test" -test.v -test.run "'^TestStepsOnARealServer\$'" |
  grep -E '^(=== RUN|--- |    install|PASS|FAIL|ok)' || fail "install, repair or uninstall failed beside Docker"
guest exec dr1-docker -- sh -c "'systemctl is-active --quiet docker && docker info >/dev/null'" ||
  fail "Docker stopped working beside Fastploy's install"
# Docker's daemon.json, base64-encoded so no quote has to survive the way into the guest:
# {"default-address-pools": [{"base": "10.42.0.0/16", "size": 24}]}
guest exec dr1-docker -- sh -c "'echo eyJkZWZhdWx0LWFkZHJlc3MtcG9vbHMiOiBbeyJiYXNlIjogIjEwLjQyLjAuMC8xNiIsICJzaXplIjogMjR9XX0K | base64 -d >/etc/docker/daemon.json'"
preflight dr1-docker 1 "Docker's default-address-pools 10.42.0.0/16"

log "the preflight's drill tests in the 80 GB guest: fsync against fio, and a btrfs root"
guest exec dr1-80 -- sh -c "'apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends fio btrfs-progs xfsprogs >/dev/null'"
guest exec-test dr1-80 "$remote/preflight.test" -test.v -test.run "'TestFsyncIsWithinTwentyPercentOfFio|TestLoopModeIsRefusedOnABtrfsRoot'" |
  grep -E '^(=== RUN|--- |    drill_test|PASS|FAIL)' || fail "the preflight's drill tests failed"

log "PASS: DR-1's preflight part on $runner: each refusal shown with its rule and value, the loop file computed per root size and role, Docker accepted and Fastploy installed beside it, fsync within 20% of fio, btrfs refused; every guest destroyed"
