#!/usr/bin/env bash
# The drill of install step 6, the volume filesystem, in Incus guests.
#
#   tools/drills/dr-1-volumes.sh <runner>
#
# On <runner>, the test bed's drill runner (test-bed-1), it creates one Incus guest at a time for each
# variant: roots of 40 GB, 80 GB and 500 GB (thin), the Builds role on 80 GB, an XFS root, and a named device holding
# ext4. In each it runs the volume filesystem's drill test (TestDR1VolumeFilesystemOnThisServer, with the guest's
# systemd and the real Agent as /usr/local/bin/fastploy-agent): install, a second install that changes nothing, repair,
# a boot of fastploy-volumes.service, uninstall keeping the data, install again and uninstall with --erase-data. The 40
# GB root must refuse loop mode with the computed shortfall. The installer's preflight and the day of image pulls that
# the drill also asks for run with the installer and the Agent's image collection. Each guest is destroyed
# after its run, also on failure. Run it from a checkout with Go; the runner is reached with
# `tailscale ssh root@<runner>`, and the drill harness (guest.mjs, host.mjs, net.mjs) is taken from this directory.
set -euo pipefail

runner="${1:?usage: dr-1-volumes.sh <runner>}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
remote=/root/st1-dr-1
job="${JOB:-st1-dr-1}"
current=""

on() { timeout 3600 tailscale ssh "root@$runner" "$@"; }
log() { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }
guest() { on "export PATH=/opt/fastploy-drill/node/bin:\$PATH; cd $remote && node drills/guest.mjs $*"; }
cleanup() {
  [ -z "$current" ] || guest destroy "$current" >/dev/null 2>&1 || true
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

# variant <name> <choice JSON> <expected refusal or ""> <create options>...
variant() {
  local name="$1" choice="$2" refused="$3"; shift 3
  # ONLY="<guest names>" runs those variants alone.
  [ -z "${ONLY:-}" ] || [[ " $ONLY " == *" $name "* ]] || return 0
  current="$name"
  guest create "$name" --bridge br-pub --job "$job" --cpus 2 --memory 4GiB "$@" >/dev/null
  on "incus file push --quiet --mode 0755 $remote/fastploy-agent $name/usr/local/bin/fastploy-agent && incus file push --quiet --mode 0755 $remote/volumes.test $name/opt/volumes.test"
  guest exec "$name" -- sh -c "'apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends xfsprogs e2fsprogs >/dev/null'"
  if [ -n "${PREPARE:-}" ]; then guest exec "$name" -- sh -c "'$PREPARE'"; fi
  guest exec "$name" --env "FASTPLOY_DRILL_CHOICE='$choice'" --env "FASTPLOY_DRILL_REFUSED='$refused'" \
    -- /opt/volumes.test -test.v -test.run "'^TestDR1VolumeFilesystemOnThisServer\$'" |
    grep -E '^(=== RUN|--- |    drill_test|        |PASS|FAIL|ok)' | sed "s/^/    [$name] /" || fail "$name: the drill test failed"
  guest destroy "$name" >/dev/null
  current=""
}

log "40 GB root (37 GiB): loop mode is refused with the computed shortfall"
variant st1-dr1-40 '{}' "short of the 20 GiB loop mode needs" --root-size 37GiB
log "80 GB root (75 GiB): loop mode"
variant st1-dr1-80 '{}' "" --root-size 75GiB
log "80 GB root with the Builds role"
variant st1-dr1-80b '{"builds":true}' "" --root-size 75GiB
log "500 GB root (466 GiB, thin)"
variant st1-dr1-500 '{}' "" --root-size 466GiB
log "an XFS root"
variant st1-dr1-xfs '{}' "" --root-size 75GiB --root-fs xfs
log "a named device holding ext4, with --wipe-volume-device"
PREPARE="mkfs.ext4 -q -F /dev/disk/by-id/fastploy-drill-dev" \
  variant st1-dr1-dev '{"device":"/dev/disk/by-id/fastploy-drill-dev","wipeDevice":true}' "" --root-size 37GiB --device 30GiB

log "PASS: DR-1's volume filesystem part on $runner: loop files sized by the plan on each root and role, a named device erased only with the flag, install twice, repair, boot and uninstall keeping or erasing the data; every guest destroyed"
