#!/usr/bin/env bash
# The volume growth drill: the volume filesystem grows under load, in an Incus guest.
#
#   tools/drills/dr-12-volume-growth.sh <runner>
#
# On <runner>, the test bed's drill runner (test-bed-1), it creates a guest with a 75 GiB root and makes the
# volume filesystem in loop mode on it (TestDR12Make), which leaves the reserve free. It then grows the guest's root
# by 25 GiB, as a customer grows a disk, and runs TestDR12GrowUnderLoad: fio writes and verifies 3 GiB in the volume
# filesystem and in a volume image on it while `fastploy-agent volumes grow` grows the loop file by 15 GiB, as the
# volumes.grow work does. It passes when fio sees no error, the filesystem has the new size and the root keeps its
# reserve for containerd's image store. The guest is destroyed at the end, also on failure. Run it from a checkout with Go; the
# runner is reached with `tailscale ssh root@<runner>`.
set -euo pipefail

runner="${1:?usage: dr-12-volume-growth.sh <runner>}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
remote=/root/st1-dr-12
name=st1-dr12

on() { timeout 3600 tailscale ssh "root@$runner" "$@"; }
log() { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }
guest() { on "export PATH=/opt/fastploy-drill/node/bin:\$PATH; cd $remote && node drills/guest.mjs $*"; }
cleanup() {
  guest destroy "$name" >/dev/null 2>&1 || true
  on "rm -rf $remote" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

log "building fastploy-agent and the volume filesystem's drill test for linux/amd64"
(cd "$here/../../agent" &&
  CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o "$work/fastploy-agent" ./cmd/fastploy-agent &&
  CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go test -c -tags integration,drill -o "$work/volumes.test" ./internal/volumes)
mkdir "$work/drills"
cp "$here"/{guest,host,net}.mjs "$work/drills/"
tar -C "$work" -czf - fastploy-agent volumes.test drills | on "rm -rf $remote && mkdir -p $remote && tar -xzf - -C $remote"

run_test() {
  guest exec "$name" "$@" | grep -E '^(=== RUN|--- |    drill_test|        |PASS|FAIL|ok)' | sed "s/^/    [$name] /"
}

log "a guest with a 75 GiB root, fio and xfsprogs; the volume filesystem made in loop mode"
guest create "$name" --bridge br-pub --job st1-dr-12 --cpus 2 --memory 4GiB --root-size 75GiB >/dev/null
on "incus file push --quiet --mode 0755 $remote/fastploy-agent $name/usr/local/bin/fastploy-agent && incus file push --quiet --mode 0755 $remote/volumes.test $name/opt/volumes.test"
guest exec "$name" -- sh -c "'apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends fio xfsprogs >/dev/null'"
run_test -- /opt/volumes.test -test.v -test.run "'^TestDR12Make\$'" || fail "the volume filesystem was not made"
guest exec "$name" -- sh -c "'df -h /var/lib /var/lib/fastploy/volumes'"

log "the guest's root grows by 25 GiB, as a customer grows the disk"
on "incus config device set $name root size=100GiB"
guest exec "$name" -- sh -c "'df -h /var/lib'"

log "the loop file grows by 15 GiB while fio writes and verifies in the volume filesystem and in a volume image"
run_test --env FASTPLOY_DRILL_GROW_BY_GIB=15 -- /opt/volumes.test -test.v -test.run "'^TestDR12GrowUnderLoad\$'" ||
  fail "growth under load failed"
run_test -- /opt/volumes.test -test.v -test.run "'^TestDR12Remove\$'" || fail "the volume filesystem was not taken apart"

log "PASS: DR-12 on $runner: the volume filesystem grew by 15 GiB online under fio with no error, and the root keeps its reserve"
