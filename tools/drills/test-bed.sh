#!/usr/bin/env bash
# The drill test bed on a bare Ubuntu 26.04 Server: Incus with the drill storage pool
# and guest profile, the drill networks, Node for the drill tools, and the runner user. Run as root from a checkout,
# or piped with the drill tools (see "Usage" below). Every mode is safe to run again; setup reports what it changed
# and a second run reports "0 changes".
#
#   test-bed.sh setup             install or repair the test bed
#   test-bed.sh clean [--reboot]  remove everything setup added, leaving the bare OS; --reboot restarts afterwards
#   test-bed.sh check             after clean and a reboot: only Tailscale listens, no unit failed, nothing left
#   test-bed.sh runner            register the drill runner (RUNNER_TOKEN from the environment); the owner runs it.
#                                 RUNNER_LABEL=gi registers it with label gi instead, as on a CI VM
#                                 whose runner takes tests.yml's go-integration jobs. RUNNER_COUNT registers more,
#                                 for jobs that may share a machine's kernel (go-integration's may not)
#   test-bed.sh ci                make the hosted CI VM a job runs on a test bed for that job (tests.yml's
#                                 go-integration): only on GitHub Actions, never on a Server
#
# Never touches tailscaled, /etc/ssh or the hosting provider's agents: Tailscale is the only way in. Incus's bridges
# and the drill NAT live in their own nftables tables (inet incus, ip fastploy_drill); the ruleset is never flushed.
set -euo pipefail

mode="${1:-}"
reboot=false
case "$mode:${2:-}" in
  setup: | check: | runner: | ci:) ;;
  clean: | clean:--reboot) [ "${2:-}" = --reboot ] && reboot=true ;;
  *)
    echo 'Usage: test-bed.sh setup | clean [--reboot] | check | runner | ci' >&2
    exit 2
    ;;
esac

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
state=/var/lib/fastploy-drill
prefix=/opt/fastploy-drill
node_version=26.13.1
node_sha256=5c063e46bab0fbc1c17cc445d7ff129cbdcd0471be6ed83b6ab864f8143bc864
# Incus from Ubuntu 26.04's archive (6.0 LTS): signed by the key apt already trusts, updated with the OS, nothing to
# add or remove but packages. incus-base runs containers only; there is no /dev/kvm for VMs.
packages=(incus-base dnsmasq-base)
# The kernel modules a guest's containers, WireGuard, firewall, volume filesystem and netem need; a guest cannot load them.
modules=overlay,br_netfilter,nf_conntrack,nf_nat,iptable_nat,iptable_filter,ip6table_nat,ip6table_filter,nft_chain_nat,xt_conntrack,vxlan,wireguard,xfs,nfnetlink_log,nft_log,nft_reject_inet,sch_netem
raw_lxc='lxc.cgroup2.devices.allow = b 7:* rwm
lxc.cgroup2.devices.allow = c 10:237 rwm
lxc.cgroup2.devices.allow = c 1:11 rwm
lxc.hook.autodev = /usr/local/lib/fastploy-drill/autodev
lxc.mount.entry = /dev/kmsg dev/kmsg none defaults,bind,create=file'

subids='root:1000000:1000000000'
changes=0
changed() {
  changes=$((changes + 1))
  echo "changed: $*"
}
fail() {
  echo "test-bed: $*" >&2
  exit 1
}

if [ "$(id -u)" -ne 0 ]; then fail 'run as root.'; fi
# A GitHub-hosted VM lives for one job: its host OS may be older, since the guests bring Ubuntu 26.04.
if [ "$mode" = ci ] && { [ "${GITHUB_ACTIONS:-}" != true ] || [ "${RUNNER_ENVIRONMENT:-}" != github-hosted ]; }; then
  fail 'ci runs only on a GitHub-hosted Actions VM (sudo --preserve-env=GITHUB_ACTIONS,RUNNER_ENVIRONMENT).'
fi
# shellcheck source=/dev/null
. /etc/os-release
tailscale_up() { systemctl is-enabled --quiet tailscaled && systemctl is-active --quiet tailscaled; }
if [ "$mode" = ci ]; then
  [ "${ID:-}:$(uname -m)" = ubuntu:x86_64 ] || fail 'needs x86_64 Ubuntu.'
else
  # A Server of the test bed runs 26.04; a CI VM that runs go-integration's guests, 24.04.
  case "${ID:-}:${VERSION_ID:-}:$(uname -m)" in
    ubuntu:26.04:x86_64 | ubuntu:24.04:x86_64) ;;
    *) fail 'needs x86_64 Ubuntu 26.04 or 24.04.' ;;
  esac
  # The one way in. Nothing here may run on a Server where it is not up and enabled for the next boot.
  tailscale_up || fail 'tailscaled must be enabled and running.'
fi

# Writes stdin to a file when its content or mode differs.
put() {
  local file="$1" mode="$2" content
  content="$(cat)"
  if [ ! -f "$file" ] || [ "$(cat "$file")" != "$content" ] || [ "$(stat -c %a "$file")" != "$mode" ]; then
    install -D -m "$mode" /dev/null "$file"
    printf '%s\n' "$content" >"$file"
    changed "$file"
    return 0
  fi
  return 1
}

installed_packages() {
  dpkg-query -W -f='${db:Status-Status} ${Package}\n' | awk '$1 == "installed" {print $2}' | LC_ALL=C sort
}

setup_packages() {
  local missing=()
  for package in "${packages[@]}"; do
    dpkg-query -W -f='${Status}' "$package" 2>/dev/null | grep 'install ok installed' >/dev/null || missing+=("$package")
  done
  [ "${#missing[@]}" -eq 0 ] && return
  local installed subid_lines
  installed="$(installed_packages)"
  subid_lines="$(cat /etc/subuid /etc/subgid)"
  DEBIAN_FRONTEND=noninteractive apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "${missing[@]}" >/dev/null
  # Record every package this run added, dependencies included, so clean purges exactly those and nothing the OS
  # already had (apt's autoremove would also take the OS's own orphans).
  install -d -m 0755 "$state"
  LC_ALL=C comm -13 <(echo "$installed") <(installed_packages) >>"$state/packages"
  # Incus gives root a range of subordinate IDs; clean takes back only a line it added.
  grep -qx "$subids" <<<"$subid_lines" || echo "$subids" >"$state/subids"
  changed "installed $(LC_ALL=C sort -u "$state/packages" | tr '\n' ' ')"
}

setup_node() {
  [ "$("$prefix/node/bin/node" --version 2>/dev/null)" = "v$node_version" ] && return
  local archive
  archive="$(mktemp)"
  curl -fsSL --proto '=https' --retry 3 -o "$archive" \
    "https://nodejs.org/dist/v$node_version/node-v$node_version-linux-x64.tar.xz"
  printf '%s  %s\n' "$node_sha256" "$archive" | sha256sum --check --quiet
  rm -rf "$prefix/node"
  install -d -m 0755 "$prefix/node"
  tar -xJf "$archive" -C "$prefix/node" --strip-components 1
  rm -f "$archive"
  changed "Node $node_version in $prefix/node"
}

setup_files() {
  # Loop devices are global: a guest gets device nodes for every minor the kernel may hand it.
  put /usr/local/lib/fastploy-drill/autodev 755 <<'HOOK' || true
#!/bin/sh
# LXC autodev hook of the drill guests (tools/drills/test-bed.sh): loop device nodes.
set -e
dev="${LXC_ROOTFS_MOUNT}/dev"
mknod -m 660 "$dev/loop-control" c 10 237
i=0
while [ "$i" -lt 256 ]; do
	mknod -m 660 "$dev/loop$i" b 7 "$i"
	i=$((i + 1))
done
HOOK
  # A guest's /proc/sys is read-only but for net, so the host carries the values a guest cannot set: the kernel
  # values the drills were proven with, and the inotify limits install step 4 sets on a Server, which the
  # install test reads back.
  if put /etc/sysctl.d/90-fastploy-drill.conf 644 <<'SYSCTL'; then
# Fastploy drill test bed (tools/drills/test-bed.sh): the kernel values the drills were proven with, and a Server's
# inotify limits (the Agent's install step 4).
vm.overcommit_memory = 1
kernel.panic = 10
kernel.panic_on_oops = 1
fs.inotify.max_user_instances = 8192
fs.inotify.max_user_watches = 524288
SYSCTL
    sysctl --quiet --load /etc/sysctl.d/90-fastploy-drill.conf
  fi
  # The runner's user runs as root only what guest.mjs needs, through this helper: Ubuntu 26.04's sudo (sudo-rs) takes
  # no patterns in a rule's arguments, so the sudoers rule names the helper, which accepts nothing else.
  put /usr/local/lib/fastploy-drill/as-root 755 <<'HELPER' || true
#!/bin/sh
# Runs as root for the drill runner user (tools/drills/test-bed.sh): list loop devices with their backing devices,
# detach one, or activate a logical volume of the drill pool so it can be passed to a guest.
set -eu
case "$*" in
  "losetup --json --list --output NAME,MAJ:MIN,BACK-MAJ:MIN,BACK-FILE") shift && exec losetup "$@" ;;
  "losetup --detach /dev/loop"*) [ "$#" -eq 3 ] && expr "$3" : '/dev/loop[0-9][0-9]*$' >/dev/null && exec losetup --detach "$3" ;;
  "lvchange --activate y --ignoreactivationskip drill/"*)
    [ "$#" -eq 5 ] && expr "$5" : 'drill/[A-Za-z0-9_.+-]*$' >/dev/null && exec lvchange --activate y --ignoreactivationskip "$5" ;;
esac
echo "as-root: not allowed: $*" >&2
exit 1
HELPER
  # The drill tools the boot unit runs, from this checkout.
  local file
  for file in host.mjs net.mjs; do
    put "$prefix/drills/$file" 644 <"$here/$file" || true
  done
  if put /etc/systemd/system/fastploy-drill-net.service 644 <<UNIT; then
[Unit]
Description=Fastploy drill networks (tools/drills/net.mjs)
After=incus.service
Requires=incus.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=$prefix/node/bin/node $prefix/drills/net.mjs up

[Install]
WantedBy=multi-user.target
UNIT
    systemctl daemon-reload
  fi
  systemctl is-enabled --quiet fastploy-drill-net.service || {
    systemctl enable --quiet fastploy-drill-net.service
    changed 'enabled fastploy-drill-net.service'
  }
}

# A loop-backed LVM thin pool: each guest's root is a thin volume of a set size and filesystem (ext4 or XFS), and a
# block volume can be passed to a guest as a named device. Thin, so a 500 GiB root fits on a 200 GB disk.
setup_incus() {
  if ! incus storage show drill >/dev/null 2>&1; then
    local free size
    free=$(($(df --output=avail -B1G / | tail -1)))
    size="${DRILL_POOL_GIB:-$((free * 6 / 10 > 120 ? 120 : free * 6 / 10))}"
    incus storage create drill lvm size="${size}GiB" lvm.thinpool_name=drill </dev/null >/dev/null
    changed "storage pool drill (lvm, ${size} GiB)"
  fi
  if ! incus profile show drill >/dev/null 2>&1; then
    incus profile create drill </dev/null >/dev/null
    changed 'profile drill'
  fi
  local key value
  while IFS='=' read -r key value; do
    if [ "$(incus profile get drill "$key" </dev/null)" != "$value" ]; then
      incus profile set drill "$key=$value" </dev/null
      changed "profile drill $key"
    fi
  done <<CONFIG
security.privileged=true
security.nesting=true
boot.autostart=false
linux.kernel_modules=$modules
CONFIG
  if [ "$(incus profile get drill raw.lxc </dev/null)" != "$raw_lxc" ]; then
    incus profile set drill raw.lxc="$raw_lxc" </dev/null
    changed 'profile drill raw.lxc'
  fi
  if ! incus profile device show drill </dev/null | grep '^root:' >/dev/null; then
    incus profile device add drill root disk path=/ pool=drill size=10GiB </dev/null >/dev/null
    changed 'profile drill root disk'
  fi
}

setup_networks() {
  local output line
  output="$("$prefix/node/bin/node" "$prefix/drills/net.mjs" up)"
  while IFS= read -r line; do
    case "$line" in changed:*) changed "${line#changed: }" ;; esac
  done <<<"$output"
  systemctl is-active --quiet fastploy-drill-net.service || systemctl start fastploy-drill-net.service
}

# The runner's user drives Incus (incus-admin) and may run only the root commands the drill tools need.
setup_runner_user() {
  if ! id drill >/dev/null 2>&1; then
    useradd --create-home --shell /bin/bash --groups incus-admin drill
    changed 'user drill'
  fi
  id -nG drill | grep -w incus-admin >/dev/null || {
    usermod -aG incus-admin drill
    changed 'drill in incus-admin'
  }
  if put /etc/sudoers.d/fastploy-drill 440 <<'SUDO'; then
# Fastploy drill runner (tools/drills/test-bed.sh): the root commands guest.mjs needs, through a checking helper.
drill ALL=(root) NOPASSWD: /usr/local/lib/fastploy-drill/as-root
SUDO
    visudo -cq -f /etc/sudoers.d/fastploy-drill >/dev/null || {
      rm -f /etc/sudoers.d/fastploy-drill
      fail 'the sudoers rule does not parse.'
    }
  fi
}

# On a host that also runs Docker (the CI VM), Docker's FORWARD policy drops what it does not know, the guests' traffic
# among it. Its DOCKER-USER chain, which Docker never flushes, accepts the drill bridges' traffic, again at every boot;
# Docker's own bridges (br- and twelve hex digits) are not among them.
setup_docker_forward() {
  systemctl cat docker.service >/dev/null 2>&1 || return 0
  put /usr/local/lib/fastploy-drill/docker-forward 755 <<'FORWARD' || true
#!/bin/sh
# Accepts the drill bridges' forwarded traffic past Docker's FORWARD policy (tools/drills/test-bed.sh).
set -e
for bridge in br-pub br-nat-+ br-sym br-cgnat; do
	for direction in -i -o; do
		iptables -C DOCKER-USER "$direction" "$bridge" -j ACCEPT 2>/dev/null ||
			iptables -I DOCKER-USER "$direction" "$bridge" -j ACCEPT
	done
done
FORWARD
  if put /etc/systemd/system/fastploy-drill-docker.service 644 <<UNIT; then
[Unit]
Description=Fastploy drill bridges past Docker's FORWARD policy (tools/drills/test-bed.sh)
After=docker.service fastploy-drill-net.service
Requires=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/lib/fastploy-drill/docker-forward

[Install]
WantedBy=multi-user.target
UNIT
    systemctl daemon-reload
  fi
  systemctl is-enabled --quiet fastploy-drill-docker.service || {
    systemctl enable --quiet fastploy-drill-docker.service
    changed 'enabled fastploy-drill-docker.service'
  }
  systemctl start fastploy-drill-docker.service
}

setup() {
  # Ubuntu 24.04 ships Incus 6.0 as one package, incus.
  if [ "${VERSION_ID:-}" = 24.04 ]; then packages=(incus dnsmasq-base lvm2 thin-provisioning-tools); fi
  setup_packages
  setup_node
  setup_files
  setup_incus
  setup_networks
  setup_runner_user
  setup_docker_forward
  echo "test-bed: $changes changes"
}

# A GitHub-hosted VM as a test bed for one job. Its runner user already has sudo, so it gets no drill user, only Incus's
# socket. Docker's FORWARD policy would drop the guests' traffic, swap would let a guest's memory limit swap instead of
# killing (the runtime's OOM test), and the VM's temporary disk under /mnt holds the storage pool, as the root
# filesystem has little free.
ci() {
  # Ubuntu 24.04 ships Incus 6.0 as one package, incus.
  packages=(incus dnsmasq-base lvm2 thin-provisioning-tools)
  iptables -P FORWARD ACCEPT
  swapoff -a
  setup_packages
  install -d -m 0711 /var/lib/incus/disks
  if mountpoint -q /mnt && ! mountpoint -q /var/lib/incus/disks; then
    install -d -m 0711 /mnt/incus-disks
    mount --bind /mnt/incus-disks /var/lib/incus/disks
  fi
  df -h / /var/lib/incus/disks
  setup_node
  setup_files
  DRILL_POOL_GIB="${DRILL_POOL_GIB:-$(($(df --output=avail -B1G /var/lib/incus/disks | tail -1) * 8 / 10))}"
  setup_incus
  setup_networks
  setfacl -m "u:${SUDO_USER:?run ci through sudo}:rw" /var/lib/incus/unix.socket
  echo "test-bed: $changes changes"
}

# Registers the drill runner: Fastploy/fastploy only, label drill, as the drill user. The owner runs this with a
# registration token; jobs then run with Incus but without root. RUNNER_COUNT runners of label RUNNER_LABEL instead:
# the first in $prefix/runner, the others in $prefix/runner-2 and on, each its own service.
runner() {
  [ -n "${RUNNER_TOKEN:-}" ] || fail 'set RUNNER_TOKEN to a runner registration token.'
  [ -x "$prefix/node/bin/node" ] || fail 'run setup first.'
  local count="${RUNNER_COUNT:-1}" label="${RUNNER_LABEL:-drill}" index directory name asset="" archive
  for index in $(seq 1 "$count"); do
    directory="$prefix/runner" name="$(hostname)-$label"
    [ "$index" -gt 1 ] && directory="$prefix/runner-$index" name="$(hostname)-$label-$index"
    if [ ! -f "$directory/.runner" ]; then
      if [ -z "$asset" ]; then
        # The latest runner release, checked against the digest GitHub publishes for it.
        # shellcheck disable=SC2016 # the single-quoted text is JavaScript
        asset="$(curl -fsSL --proto '=https' https://api.github.com/repos/actions/runner/releases/latest |
          "$prefix/node/bin/node" -e '
            const release = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
            const name = `actions-runner-linux-x64-${release.tag_name.slice(1)}.tar.gz`;
            const asset = release.assets.find((entry) => entry.name === name);
            console.log(asset.browser_download_url, asset.digest.replace("sha256:", ""));')"
        archive="$(mktemp)"
        curl -fsSL --proto '=https' -o "$archive" "${asset% *}"
        printf '%s  %s\n' "${asset#* }" "$archive" | sha256sum --check --quiet
      fi
      install -d -o drill -g drill "$directory"
      tar -xzf "$archive" -C "$directory"
      chown -R drill:drill "$directory"
      sudo -u drill "$directory/config.sh" --unattended --replace --url https://github.com/Fastploy/fastploy \
        --token "$RUNNER_TOKEN" --name "$name" --labels "$label" --no-default-labels
      (cd "$directory" && ./svc.sh install drill)
      changed "runner $name"
    fi
    (cd "$directory" && ./svc.sh start)
  done
  [ -n "${archive:-}" ] && rm -f "$archive"
  return 0
}

# Detaches every loop device but the storage pool's own, innermost first: a loop on a file inside another loop's
# filesystem keeps that one busy until it goes.
detach_guest_loops() {
  local device back
  for _ in 1 2 3 4 5; do
    local left=0
    while read -r device back; do
      case "$back" in /var/lib/incus/disks/*) continue ;; esac
      losetup --detach "$device" 2>/dev/null || true
      left=1
    done < <(losetup --list --noheadings --output NAME,BACK-FILE 2>/dev/null)
    [ "$left" -eq 0 ] && return
    sleep 1
  done
}

clean_incus() {
  command -v incus >/dev/null || return 0
  systemctl is-active --quiet incus.socket incus.service 2>/dev/null || systemctl start incus.service
  incus stop --all --force </dev/null 2>/dev/null || true
  detach_guest_loops
  local name
  for name in $(incus list --format csv --columns n </dev/null); do incus delete --force "$name" </dev/null; done
  for name in $(incus storage volume list drill --format csv --columns tn </dev/null 2>/dev/null | awk -F, '$1 == "custom" {print $2}'); do
    incus storage volume delete drill "$name" </dev/null
  done
  for name in $(incus image list --format csv --columns f </dev/null); do incus image delete "$name" </dev/null; done
  if [ -x "$prefix/node/bin/node" ] && [ -f "$prefix/drills/net.mjs" ]; then
    "$prefix/node/bin/node" "$prefix/drills/net.mjs" down
  fi
  for name in $(incus network list --format csv --columns nt </dev/null | awk -F, '$2 == "bridge" {print $1}'); do
    incus network delete "$name" </dev/null
  done
  incus profile delete drill </dev/null 2>/dev/null || true
  incus profile device remove default root </dev/null 2>/dev/null || true
  incus storage delete drill </dev/null 2>/dev/null || true
  changed 'removed Incus guests, volumes, images, networks, profile and pool'
}

clean_runner() {
  local directory removed=false
  for directory in "$prefix/runner" "$prefix"/runner-*; do
    [ -d "$directory" ] || continue
    if [ -f "$directory/.service" ]; then
      (cd "$directory" && ./svc.sh stop && ./svc.sh uninstall) || true
    fi
    if [ -f "$directory/.runner" ] && [ -n "${RUNNER_REMOVE_TOKEN:-}" ]; then
      sudo -u drill "$directory/config.sh" remove --token "$RUNNER_REMOVE_TOKEN" || true
    elif [ -f "$directory/.runner" ]; then
      echo "test-bed: the runner of $directory stays listed in GitHub; remove it there or pass RUNNER_REMOVE_TOKEN." >&2
    fi
    removed=true
  done
  [ "$removed" = true ] && changed 'removed the runners'
  return 0
}

clean() {
  clean_runner
  if systemctl list-unit-files fastploy-drill-docker.service >/dev/null 2>&1; then
    systemctl disable --now --quiet fastploy-drill-docker.service 2>/dev/null || true
    for bridge in br-pub br-nat-+ br-sym br-cgnat; do
      iptables -D DOCKER-USER -i "$bridge" -j ACCEPT 2>/dev/null || true
      iptables -D DOCKER-USER -o "$bridge" -j ACCEPT 2>/dev/null || true
    done
  fi
  if systemctl list-unit-files fastploy-drill-net.service >/dev/null 2>&1; then
    systemctl disable --now --quiet fastploy-drill-net.service 2>/dev/null || true
  fi
  systemctl stop fastploy-drill-cgnat-dhcp.service 2>/dev/null || true
  clean_incus
  if [ -f "$state/packages" ]; then
    # shellcheck disable=SC2046 # one package name per line
    DEBIAN_FRONTEND=noninteractive apt-get purge -y -qq $(LC_ALL=C sort -u "$state/packages") >/dev/null
    changed "purged $(LC_ALL=C sort -u "$state/packages" | tr '\n' ' ')"
  fi
  if [ -f "$state/subids" ]; then
    sed -i "/^$subids\$/d" /etc/subuid /etc/subgid
    changed 'removed the subordinate IDs Incus added'
  fi
  # What the packages leave behind, and every file setup wrote.
  rm -rf /var/lib/incus /var/log/incus /var/cache/incus /run/incus "$prefix" "$state" \
    /usr/local/lib/fastploy-drill /etc/systemd/system/fastploy-drill-net.service \
    /etc/systemd/system/fastploy-drill-docker.service /etc/sysctl.d/90-fastploy-drill.conf \
    /etc/sudoers.d/fastploy-drill /run/fastploy-drill-net.nft /run/fastploy-drill-cgnat.leases
  systemctl daemon-reload
  if id drill >/dev/null 2>&1; then
    userdel --remove drill 2>/dev/null || userdel drill
    changed 'user drill'
  fi
  getent group incus-admin >/dev/null && groupdel incus-admin 2>/dev/null || true
  getent group incus >/dev/null && groupdel incus 2>/dev/null || true
  echo "test-bed: clean, $changes changes"
  if [ "$reboot" = true ]; then
    tailscale_up || fail 'tailscaled is not enabled and running; not rebooting.'
    echo 'test-bed: rebooting; run "test-bed.sh check" when the Server is back.'
    systemctl reboot
  fi
}

# The bare OS: nothing but Tailscale listens beyond loopback, no unit failed, and nothing of the test bed is left.
check() {
  local problems=0 line
  report() {
    problems=$((problems + 1))
    echo "not bare: $*"
  }
  while read -r line; do
    report "listening: $line"
  done < <(ss --listening --tcp --udp --numeric --processes --no-header |
    awk '$5 !~ /^(127\.|\[::1\]|\[?::ffff:127\.)/ && $5 !~ /%lo:/ && $0 !~ /"tailscaled"/')
  while read -r line; do
    [ -n "$line" ] && report "failed unit: $line"
  done < <(systemctl list-units --failed --plain --no-legend)
  for package in incus incus-base incus-client lxcfs; do
    dpkg-query -W -f='${Status}' "$package" 2>/dev/null | grep 'install ok installed' >/dev/null && report "package $package"
  done
  for path in /var/lib/incus "$prefix" "$state" /usr/local/lib/fastploy-drill /etc/sysctl.d/90-fastploy-drill.conf \
    /etc/sudoers.d/fastploy-drill /etc/systemd/system/fastploy-drill-net.service \
    /etc/systemd/system/fastploy-drill-docker.service; do
    [ -e "$path" ] && report "path $path"
  done
  id drill >/dev/null 2>&1 && report 'user drill'
  nft list tables | grep -E 'fastploy_drill|incus' >/dev/null && report 'nftables table of the test bed'
  [ -n "$(losetup --list --noheadings)" ] && report 'loop devices attached'
  tailscale_up || report 'tailscaled not enabled and running'
  if [ "$problems" -eq 0 ]; then
    echo 'test-bed: bare (only Tailscale listening, no failed units, nothing of the test bed left)'
    return 0
  fi
  return 1
}

"$mode"
