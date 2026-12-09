#!/usr/bin/env bash
# Prepares a fresh Ubuntu 24.04 or 26.04 VPS as the Fastploy control-plane host. Safe to run again.
# tools/provision-host.sh runs it over SSH from an operator's machine. Settings come from the environment:
#   TAILSCALE_HOSTNAME  optional name on the tailnet, for example control-plane-2
#   TAILSCALE_AUTH_KEY  optional tagged auth key; without it, tailscale up prints a login URL
# Deployment installs the Cloudflare Tunnel token from the vault and starts the tunnel once the release runs.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo 'Run this script as root.' >&2
  exit 1
fi
. /etc/os-release
# Docker and Tailscale publish a repository per release, named by its codename.
case "${ID:-}:${VERSION_CODENAME:-}" in
  ubuntu:noble | ubuntu:resolute) release="$VERSION_CODENAME" ;;
  *)
    echo 'This script supports Ubuntu 24.04 (noble) and 26.04 (resolute) only.' >&2
    exit 1
    ;;
esac
export DEBIAN_FRONTEND=noninteractive
umask 022

apt-get update
apt-get install -y ca-certificates curl

# Official package repositories, each pinned to its own signing key.
install -d -m 0755 /etc/apt/keyrings
add_repository() {
  local name="$1" key_url="$2" key_file="/etc/apt/keyrings/$3" entry="$4"
  curl -fsSL --proto '=https' -o "$key_file" "$key_url"
  chmod 0644 "$key_file"
  printf '%s\n' "$entry" >"/etc/apt/sources.list.d/$name.list"
}
arch="$(dpkg --print-architecture)"
add_repository docker https://download.docker.com/linux/ubuntu/gpg docker.asc \
  "deb [arch=$arch signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $release stable"
add_repository tailscale "https://pkgs.tailscale.com/stable/ubuntu/$release.noarmor.gpg" tailscale.gpg \
  "deb [signed-by=/etc/apt/keyrings/tailscale.gpg] https://pkgs.tailscale.com/stable/ubuntu $release main"
add_repository cloudflared https://pkg.cloudflare.com/cloudflare-main.gpg cloudflare-main.gpg \
  "deb [signed-by=/etc/apt/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main"
apt-get update
# restic and rclone take the control plane's encrypted backups to R2 (deploy/backup.sh).
apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin \
  jq rclone restic tailscale cloudflared ufw
systemctl enable --now docker tailscaled

# GitHub's CDN resets long IPv6 transfers from a production host partway (2 of 3 pulls of a 468 MB blob; IPv4 3 of 3),
# which fails releases at the image pull. An unreachable route for GitHub's
# IPv6 range makes Docker and curl fall back to IPv4 at once; IPv6 to everything else is unchanged.
cat >/etc/systemd/system/fastploy-ghcr-ipv4.service <<'UNIT'
[Unit]
Description=Reach GitHub (ghcr.io and its CDN) over IPv4: its IPv6 transfers reset mid-pull from this host
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/ip -6 route replace unreachable 2606:50c0::/32
ExecStop=/usr/sbin/ip -6 route del unreachable 2606:50c0::/32

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now fastploy-ghcr-ipv4.service

# Deployment state is root-only. Deployment creates the rest itself.
install -d -m 0700 -o root -g root /opt/fastploy

# Administration and deployment use Tailscale SSH. The auth key reaches tailscale through a
# private file, so it never appears in a process list.
if ! tailscale status >/dev/null 2>&1; then
  up=(up --ssh --advertise-tags=tag:fastploy-prod)
  if [ -n "${TAILSCALE_HOSTNAME:-}" ]; then up+=("--hostname=$TAILSCALE_HOSTNAME"); fi
  if [ -n "${TAILSCALE_AUTH_KEY:-}" ]; then
    key_file="$(mktemp)"
    trap 'rm -f "$key_file"' EXIT
    printf '%s' "$TAILSCALE_AUTH_KEY" >"$key_file"
    up+=("--auth-key=file:$key_file")
  fi
  tailscale "${up[@]}"
fi
# A node joined earlier, by hand or by a provider image, may lack Tailscale SSH or the tag.
tailscale_ready() {
  tailscale status --json 2>/dev/null | jq -e '.Self.Tags // [] | index("tag:fastploy-prod")' >/dev/null
}
if tailscale status >/dev/null 2>&1; then
  tailscale set --ssh
fi

# Public HTTPS arrives through Cloudflare Tunnel. Deployment writes the token to a root-only file that
# cloudflared reads with --token-file (cloudflared 2025.4.0 or later), then enables the unit. A host that
# never deployed therefore never joins the tunnel, so it cannot take traffic from a running one.
tunnel_token=/etc/cloudflared/fastploy-tunnel-token
install -d -m 0700 /etc/cloudflared
cat >/etc/systemd/system/cloudflared.service <<EOF
[Unit]
Description=Cloudflare Tunnel for the Fastploy control plane
After=network-online.target
Wants=network-online.target
ConditionPathExists=$tunnel_token

[Service]
Type=notify
ExecStart=/usr/bin/cloudflared --no-autoupdate tunnel run --token-file $tunnel_token
Restart=on-failure
RestartSec=5s

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload

# Deny every inbound connection except Tailscale. Compose publishes only on loopback, and
# Cloudflare Tunnel and Tailscale need outbound connections only. The tailnet policy grants
# SSH to tag:fastploy-prod, so enabling the firewall without that tag would lock out the next
# login. It waits until Tailscale is connected with the tag and Tailscale SSH is on.
if tailscale_ready; then
  ufw default deny incoming
  ufw default allow outgoing
  ufw allow in on tailscale0
  ufw allow 41641/udp comment 'Tailscale direct connections'
  ufw --force enable
  # Administration uses Tailscale SSH only. cloud-init starts OpenSSH even when it is disabled, so it is masked,
  # and should it ever run again it accepts keys only. The provider's console, with the default user's password,
  # stays the last resort. OpenSSH stops half a minute later, so the session running this script ends on its own.
  install -d -m 0755 /etc/ssh/sshd_config.d
  cat >/etc/ssh/sshd_config.d/00-fastploy.conf <<'SSHD'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
SSHD
  systemctl mask ssh.socket ssh.service >/dev/null 2>&1 || true
  systemd-run --on-active=30 --collect systemctl stop ssh.socket ssh.service >/dev/null 2>&1 || true
  echo 'Firewall enabled and OpenSSH turned off; reconnect with: tailscale ssh root@HOST'
else
  echo 'Tailscale is not connected as tag:fastploy-prod, so the firewall stays disabled.' >&2
  echo 'Run: tailscale up --ssh --advertise-tags=tag:fastploy-prod --force-reauth, then run this script again.' >&2
fi

echo "Host ready: $(docker --version), $(docker compose version), $(restic version), $(tailscale version | head -n 1)."
