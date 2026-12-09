#!/usr/bin/env bash
# Lists what Fastploy left on a Server after `fastploy-agent uninstall --erase-data`, and exits 1 when anything is left.
# It runs on the Server: `ssh root@<server> bash -s < tools/drills/leftovers.sh`, or inside a drill guest with
# `incus exec <guest> -- bash -s`. The test bed's own drill networks (tools/drills/net.mjs: `fastploy-drill-*` units,
# the `ip fastploy_drill` table, `fpd-*` namespaces) are not Fastploy's and are left out.
set -uo pipefail
left=0
check() {
  local what="$1" found
  found="$(eval "$2" 2>/dev/null | grep -v '^$' || true)"
  if [ -n "$found" ]; then
    left=1
    printf 'LEFT  %s:\n%s\n' "$what" "$(printf '%s\n' "$found" | sed 's/^/        /')"
  else
    printf 'none  %s\n' "$what"
  fi
}
check "directories and files" 'ls -d /var/lib/fastploy /etc/fastploy /run/fastploy /run/fastploy-agent /run/fastploy-proxy \
  /var/lib/fastploy-proxy /usr/local/lib/fastploy /opt/fastploy /usr/local/bin/fastploy-agent /etc/sysctl.d/90-fastploy.conf \
  /etc/apt/apt.conf.d/52fastploy-updates /etc/nftables.d/*fastploy* /var/cache/apparmor/*/fastploy-buildkit'
check "unit files" 'ls /etc/systemd/system/ /etc/systemd/system/*.wants/ /run/systemd/transient/ | grep "^fastploy-" | grep -v "^fastploy-drill-"'
check "units systemd knows" 'systemctl list-units --all --plain --no-legend --full "fastploy-*" | grep -v "^fastploy-drill-"'
check "nftables tables" 'nft list tables | grep fastploy | grep -v fastploy_drill'
check "links" 'ip -o link show | awk -F": " "{print \$2}" | grep -E "^(wg0|fp0|fp[0-9a-f]{6,}|vfp)"'
check "mounts" 'grep fastploy /proc/self/mounts'
check "loop devices" 'losetup -a | grep fastploy'
check "processes" 'ps -eo pid,args --no-headers | grep -E "fastploy-agent|/usr/local/lib/fastploy/|buildkitd|registry serve" | grep -v grep'
check "cgroups" 'ls -d /sys/fs/cgroup/fastploy* /sys/fs/cgroup/system.slice/fastploy-*.service 2>/dev/null | grep -v fastploy-drill'
check "AppArmor profiles" 'grep "^fastploy" /sys/kernel/security/apparmor/profiles'
exit $left
