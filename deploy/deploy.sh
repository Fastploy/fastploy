#!/usr/bin/env bash
# Deploys the Fastploy control plane on this host. The release workflow uploads the release to
# /opt/fastploy/incoming and runs this script from there as root:
#   deploy.sh                 upgrade the running control plane, after a backup
#   deploy.sh --initialize    start a new, empty installation
#   deploy.sh --restore       start this fresh host from the old one's backups: its database to the end of the WAL
#                             archive, which the old one wrote until it stopped
# The release holds deploy/ from the repository, images.env with the image digests, and the configuration from
# tools/deployment/configuration.mjs.
set -euo pipefail
shopt -s nullglob

root=/opt/fastploy
incoming="$root/incoming"
mode="${1:-upgrade}"
fail() {
  echo "$1" >&2
  exit 1
}
case "$mode" in
  upgrade | --initialize | --restore) ;;
  *) fail 'Usage: deploy.sh [--initialize|--restore]' ;;
esac
[ "$(id -u)" -eq 0 ] || fail 'Run deploy.sh as root.'
[ "$(cd "$(dirname "$0")" && pwd)" = "$incoming" ] || fail "Run deploy.sh from $incoming."

# The Compose file needs `up --wait --wait-timeout` and the migrate step's `service_completed_successfully`: refuse an
# older Compose before anything changes, rather than fail halfway.
compose_version="$(docker compose version --short 2>/dev/null || true)"
compose_version="${compose_version#v}"
echo "Docker Compose ${compose_version:-missing}"
[ -n "$compose_version" ] && printf '%s\n%s\n' 2.17.0 "$compose_version" | LC_ALL=C sort -V -C ||
  fail "Docker Compose ${compose_version:-is missing; it} must be 2.17 or later. Update docker-compose-plugin on this host."

# Deployments and backups take turns.
exec 9>"$root/deploy.lock"
flock --nonblock 9 || fail 'Another deployment or backup is running.'

# The PostgreSQL volume is the installation: everything else can be recreated from the release.
if docker volume inspect fastploy_postgres-data >/dev/null 2>&1; then installed=true; else installed=false; fi
case "$mode:$installed" in
  upgrade:false) fail 'This host has no installation. Use --initialize for a new one, or --restore to move one here.' ;;
  --initialize:true | --restore:true) fail 'This host already has an installation; deploy.sh upgrades it.' ;;
esac

# Stored data, enrolled Servers and backups depend on these values, so a deployment never changes them.
if [ "$mode" = upgrade ]; then
  container="$(docker ps --all --quiet --filter label=com.docker.compose.project=fastploy \
    --filter label=com.docker.compose.service=fastploy | head -n 1)"
  [ -n "$container" ] || fail 'The fastploy container is missing, so its secrets cannot be compared.'
  current="$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/run/secrets"}}{{.Source}}{{end}}{{end}}' "$container")"
  for name in postgres-password auth-secret agent-gateway-key; do
    cmp -s "$current/$name" "$incoming/secrets/$name" ||
      fail "The vault's $name differs from the one production runs with. Stable secrets need a planned rotation."
  done
  # The encryption key rotates: a new key needs the running one as the previous key,
  # and a running key leaves only once no stored value needs it.
  kept() {
    [ -e "$1" ] && { cmp -s "$1" "$incoming/secrets/encryption-key" ||
      { [ -e "$incoming/secrets/encryption-key-previous" ] && cmp -s "$1" "$incoming/secrets/encryption-key-previous"; }; }
  }
  kept "$current/encryption-key" ||
    fail "The vault's FP_ENCRYPTION_KEY differs from the one production runs with. To rotate it, set FP_ENCRYPTION_KEY_PREVIOUS to the running key."
  if [ -e "$current/encryption-key-previous" ] && ! kept "$current/encryption-key-previous"; then
    docker exec "$container" node dist/reencrypt-secrets.js --check ||
      fail 'Stored values still need FP_ENCRYPTION_KEY_PREVIOUS. Run the re-encryption before removing it.'
  fi
  # Checked before it is installed: a wrong key would fail this deployment's backup and every scheduled one.
  cmp -s "$root/recovery/key" "$incoming/recovery/key" ||
    fail "The vault's FP_CHECKPOINT_KEY differs from the one production's backups use. It needs a planned rotation."
fi

# The release and its configuration. Secret files are replaced in place, so the running application's mount
# sees them; the configuration revision in runtime.env makes Compose restart what reads them.
install -d -m 0700 "$root/secrets" "$root/recovery"
install -m 0600 "$incoming/recovery/key" "$incoming/recovery/rclone.conf" "$root/recovery/"
install -m 0600 "$incoming/compose.yml" "$incoming/runtime.env" "$incoming/images.env" "$root/"
install -m 0700 "$incoming/backup.sh" "$root/"
for file in "$root"/secrets/*; do
  [ -e "$incoming/secrets/$(basename "$file")" ] || rm -f "$file"
done
install -m 0600 "$incoming"/secrets/* "$root/secrets/"
# The application runs as UID 1001. uutils install, Ubuntu 26.04's, takes no numeric owner, so chown sets it.
chown -R 1001:1001 "$root/secrets"
install -m 0644 "$incoming/fastploy-backup.service" "$incoming/fastploy-backup.timer" /etc/systemd/system/
systemctl daemon-reload
# PostgreSQL's WAL archive reads its configuration from the recovery files.
"$root/backup.sh" wal-config

compose=(docker compose --project-name fastploy --file "$root/compose.yml"
  --env-file "$root/runtime.env" --env-file "$root/images.env")
"${compose[@]}" config --quiet
# The registry connection sometimes drops mid-pull (host-setup.sh sends GitHub's traffic over IPv4 for the
# IPv6 resets some VPS networks show). A pull only adds layers, so retrying it is safe; nothing that runs
# changes before every image is here.
for attempt in 1 2 3 4 5; do
  "${compose[@]}" pull --quiet && break
  [ "$attempt" -lt 5 ] || fail "Pulling the release's images failed five times."
  echo "Pulling the images failed (attempt $attempt of 5); retrying in $((attempt * 15)) s." >&2
  sleep $((attempt * 15))
done

case "$mode" in
  upgrade) "$root/backup.sh" ;;
  --restore)
    # The newest base backup and the WAL archive to its end, into the new PostgreSQL before its first start.
    "${compose[@]}" create
    "$root/backup.sh" restore
    ;;
esac

"${compose[@]}" up --detach --wait --wait-timeout 600 --remove-orphans

# Public traffic reaches this host only once its control plane runs, so a new host never answers empty.
token=/etc/cloudflared/fastploy-tunnel-token
if cmp -s "$incoming/host/tunnel-token" "$token"; then
  systemctl enable --now cloudflared
else
  install -D -m 0600 "$incoming/host/tunnel-token" "$token"
  systemctl enable cloudflared
  systemctl restart cloudflared
fi
# Restarted, so a changed schedule applies to a timer that already runs.
systemctl enable fastploy-backup.timer
systemctl restart fastploy-backup.timer

. "$root/runtime.env"
healthy() {
  curl -fsS --max-time 10 http://127.0.0.1:3850/api/health | grep '"status":"ok"' >/dev/null &&
    curl -fsS --max-time 10 "$PUBLIC_URL/api/health" | grep '"status":"ok"' >/dev/null
}
for _ in $(seq 1 60); do
  if healthy; then
    echo "Deployed $(sed -n 's/^FASTPLOY_IMAGE=//p' "$root/images.env")."
    exit 0
  fi
  sleep 2
done
fail 'The control plane started, but its health checks did not pass within two minutes.'
