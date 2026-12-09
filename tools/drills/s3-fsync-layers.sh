#!/usr/bin/env bash
# Measures fsync through the volume filesystem's two loop layers, on a bare Server.
#
#   tools/drills/s3-fsync-layers.sh <server> [repetitions]
#
# On <server>, reached with `tailscale ssh root@<server>`, it runs etcd's fio recipe (`--rw=write --ioengine=sync
# --fdatasync=1 --bs=2300 --size=22m`) on the root filesystem, on an outer XFS on a loop file (as install step 6 makes
# it: fallocated, `losetup --direct-io=on --sector-size 4096`, `mkfs.xfs -m crc=1,reflink=1`), and inside a sparse
# volume image on it (as the Agent stages one). Then the inner layer again with one setting changed at a time:
# the outer loop without direct I/O, with 512-byte sectors, the outer file zero-filled instead of fallocated, the
# inner loop without direct I/O or with 512-byte sectors, and the loop devices' queue depth (nr_requests, 128 by
# default and at most) at 1 and 4. Each line printed is `<layer> <variant> <run> p50=<ms> p99=<ms>`. fio is
# installed for the run and the packages it brought are purged after; everything made is removed, also on failure.
set -euo pipefail

server="${1:?usage: s3-fsync-layers.sh <server> [repetitions]}"
repetitions="${2:-3}"

timeout 7200 tailscale ssh "root@$server" "REPETITIONS=$repetitions bash -s" <<'REMOTE'
set -euo pipefail
# sort and comm compare the package lists byte by byte, whatever the Server's locale.
export LC_ALL=C
work=/var/tmp/st1-s3
loops=()
mounts=()
before="$(mktemp)"
dpkg-query -W -f='${Package}\n' | sort >"$before"

cleanup() {
  set +e
  for ((i = ${#mounts[@]} - 1; i >= 0; i--)); do umount "${mounts[$i]}" 2>/dev/null || true; done
  for ((i = ${#loops[@]} - 1; i >= 0; i--)); do losetup -d "${loops[$i]}" 2>/dev/null || true; done
  rm -rf "$work"
  added="$(comm -13 "$before" <(dpkg-query -W -f='${Package}\n' | sort) | tr '\n' ' ')"
  [ -z "$added" ] || DEBIAN_FRONTEND=noninteractive apt-get purge -y -qq $added >/dev/null
  rm -f "$before"
}
trap cleanup EXIT

DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends fio >/dev/null
mkdir -p "$work/root"
echo "# $(hostname) kernel $(uname -r) fio $(fio --version) root $(findmnt -no FSTYPE,SOURCE /)"

# fiorun <directory> <layer> <variant>: the recipe REPETITIONS times, p50 and p99 of fdatasync in ms.
fiorun() {
  local directory="$1" layer="$2" variant="$3"
  for run in $(seq 1 "$REPETITIONS"); do
    fio --name=s3 --directory="$directory" --rw=write --ioengine=sync --fdatasync=1 --bs=2300 --size=22m \
      --output-format=json 2>/dev/null |
      python3 -c 'import json,sys; p=json.load(sys.stdin)["jobs"][0]["sync"]["lat_ns"]["percentile"]; print("p50=%.2f p99=%.2f" % (p["50.000000"]/1e6, p["99.000000"]/1e6))' |
      sed "s/^/$layer $variant $run /"
    rm -f "$directory"/s3.*
  done
}

# layer <file> <sector> <dio> <mountpoint>: a loop device over file (in $device), XFS on it, mounted.
layer() {
  local file="$1" sector="$2" dio="$3" mountpoint="$4"
  device="$(losetup --find --show --direct-io="$dio" --sector-size "$sector" "$file")"
  loops+=("$device")
  mkfs.xfs -q -f -m crc=1,reflink=1 -s size="$sector" "$device"
  mkdir -p "$mountpoint"
  mount -o noatime,inode64 "$device" "$mountpoint"
  mounts+=("$mountpoint")
}

unlayer() {
  umount "${mounts[-1]}"; unset 'mounts[-1]'
  losetup -d "${loops[-1]}"; unset 'loops[-1]'
}

# stack <variant> <outer prep> <outer sector> <outer dio> <inner sector> <inner dio> [nr_requests]
stack() {
  local variant="$1" prep="$2" osector="$3" odio="$4" isector="$5" idio="$6" requests="${7:-}" outer inner
  rm -f "$work/outer.img"
  if [ "$prep" = zero ]; then
    dd if=/dev/zero of="$work/outer.img" bs=16M count=512 oflag=direct status=none
  else
    fallocate -l 8GiB "$work/outer.img"
  fi
  layer "$work/outer.img" "$osector" "$odio" "$work/outer"
  outer="$device"
  truncate -s 4GiB "$work/outer/volume.img"
  layer "$work/outer/volume.img" "$isector" "$idio" "$work/inner"
  inner="$device"
  if [ -n "$requests" ]; then
    for device in "$outer" "$inner"; do echo "$requests" >"/sys/block/${device#/dev/}/queue/nr_requests"; done
  fi
  [ "$variant" != baseline ] || fiorun "$work/outer" outer baseline
  fiorun "$work/inner" inner "$variant"
  unlayer; unlayer
  rm -f "$work/outer.img"
}

fiorun "$work/root" root baseline
stack baseline fallocate 4096 on 4096 on
stack outer-dio-off fallocate 4096 off 4096 on
stack outer-512 fallocate 512 on 4096 on
stack outer-zeroed zero 4096 on 4096 on
stack inner-dio-off fallocate 4096 on 4096 off
stack inner-512 fallocate 4096 on 512 on
stack queue-1 fallocate 4096 on 4096 on 1
stack queue-4 fallocate 4096 on 4096 on 4
fiorun "$work/root" root again
REMOTE
