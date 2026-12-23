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
# A move to a newer PostgreSQL major works here; its target file marks one in progress (postgres_major).
upgrade_work="$root/postgres-upgrade"
rotate_auth_secret="$root/rotate-auth-secret"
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
  for name in postgres-password agent-gateway-key; do
    cmp -s "$current/$name" "$incoming/secrets/$name" ||
      fail "The vault's $name differs from the one production runs with. Stable secrets need a planned rotation."
  done
  # A new one signs everyone out and breaks every two-factor enrollment, so only the marker its runbook makes on this
  # host lets it through, once (docs/security-incident-response.md).
  cmp -s "$current/auth-secret" "$incoming/secrets/auth-secret" || [ -e "$rotate_auth_secret" ] ||
    fail "The vault's auth-secret differs from the one production runs with. To rotate a leaked one, follow docs/security-incident-response.md."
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
# The running release's files, which a failed move to a newer PostgreSQL major puts back (postgres_major). After an
# interrupted move the files there are still the release that runs.
if [ "$mode" = upgrade ] && [ ! -e "$upgrade_work/target" ]; then
  install -d -m 0700 "$root/previous"
  cp -p "$root/compose.yml" "$root/runtime.env" "$root/images.env" "$root/backup.sh" "$root/previous/"
fi
install -m 0600 "$incoming/recovery/key" "$incoming/recovery/rclone.conf" "$root/recovery/"
install -m 0600 "$incoming/compose.yml" "$incoming/runtime.env" "$incoming/images.env" "$root/"
install -m 0700 "$incoming/backup.sh" "$root/"
for file in "$root"/secrets/*; do
  [ -e "$incoming/secrets/$(basename "$file")" ] || rm -f "$file"
done
install -m 0600 "$incoming"/secrets/* "$root/secrets/"
rm -f "$rotate_auth_secret"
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

# A release whose PostgreSQL is a newer major than the data directory carries the database over: the control plane
# stops, a dump of the running PostgreSQL is restored into a new data directory of the new major beside the old one,
# and every table's row count must match before the new image starts on it. A failure, or a stop of this script,
# starts the old containers again on the old directory with the running release's files; the directory is kept for a
# rollback either way (deploy/README.md, "PostgreSQL major versions").
upgraded_major='' old_pgdata=''
postgres_major() {
  local image old new pgdata volume size tables before after status=0
  image="$(sed -n 's/^POSTGRES_IMAGE=//p' "$root/images.env")"
  old="$(container_of postgres)"
  pgdata="$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$old" | sed -n 's/^PGDATA=//p')"
  new="$(docker run --rm --network none --entrypoint sh "$image" -c 'echo "$PG_MAJOR"')"
  [ "$pgdata" != "/var/lib/postgresql/$new/docker" ] || return 0
  volume="$(docker volume inspect --format '{{.Mountpoint}}' fastploy_postgres-data)"
  [ ! -e "$volume/$new/docker" ] ||
    fail "PostgreSQL $new's data directory exists already beside the running one: move $volume/$new/docker away first."
  # The new directory takes about the database's size in the volume, and the dump about as much again in $root.
  size="$(du -sb "$volume${pgdata#/var/lib/postgresql}" | cut -f1)"
  if [ "$(stat -c %d "$volume")" = "$(stat -c %d "$root")" ]; then
    [ "$(free_bytes "$volume")" -gt $((size * 3)) ] ||
      fail "The disk has less free space than three times the database, which the move to PostgreSQL $new needs."
  else
    [ "$(free_bytes "$volume")" -gt $((size * 2)) ] && [ "$(free_bytes "$root")" -gt $((size * 2)) ] ||
      fail "The volume or $root has less free space than twice the database, which the move to PostgreSQL $new needs."
  fi
  echo "Moving the database from $pgdata to PostgreSQL $new."
  rm -rf "$upgrade_work"
  install -d -m 0700 "$upgrade_work"
  # What an interrupted move removes at the next deployment (resume_interrupted_move).
  echo "$volume/$new/docker" >"$upgrade_work/target"
  trap 'rollback_major; fail "The move to PostgreSQL $new was stopped; the control plane runs again on $pgdata."' INT TERM HUP
  # Every table's exact row count, as a sorted list to compare.
  tables="SELECT string_agg(format('SELECT %L, count(*) FROM %I.%I', table_name, table_schema, table_name), ' UNION ALL ')
    FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'"
  counts() {
    local union
    union="$(docker exec "$1" psql --username=fastploy --dbname=fastploy -tAc "$tables")" && [ -n "$union" ] &&
      docker exec "$1" psql --username=fastploy --dbname=fastploy -tA -F ' ' -c "$union" | LC_ALL=C sort
  }
  {
    "${compose[@]}" stop fastploy fastploy-worker &&
      before="$(counts "$old")" && [ -n "$before" ] &&
      docker exec "$old" pg_dump --username=fastploy --format=custom fastploy >"$upgrade_work/fastploy.dump" &&
      "${compose[@]}" stop postgres &&
      # The new major's first start makes its cluster with the installation's user, database and password. The image
      # refuses to make one at its own data directory while another major's lies beside it, so the volume is mounted
      # a second time and the cluster made through that path, into the same directory.
      docker run --detach --name fastploy-postgres-upgrade --network none --volumes-from "$old" \
        --volume fastploy_postgres-data:/srv/postgresql -e "PGDATA=/srv/postgresql/$new/docker" \
        -e POSTGRES_USER=fastploy -e POSTGRES_DB=fastploy -e POSTGRES_PASSWORD_FILE=/run/secrets/postgres-password \
        "$image" >/dev/null &&
      ready fastploy-postgres-upgrade &&
      docker exec -i fastploy-postgres-upgrade pg_restore --username=fastploy --dbname=fastploy --no-owner \
        --exit-on-error --single-transaction <"$upgrade_work/fastploy.dump" &&
      # The dump names the old cluster, which would read as a restore at the next start and hold every Compute
      # (control-plane-restore.service.ts): nothing was lost, so the new cluster is recorded as the database's own.
      docker exec -i fastploy-postgres-upgrade psql --username=fastploy --dbname=fastploy -v ON_ERROR_STOP=1 -q <<'SQL' &&
UPDATE control_plane_database SET "recordedAt" = now(), "systemIdentifier" = system_identifier::text,
  "timeline" = ('x' || substr(pg_walfile_name(pg_current_wal_lsn()), 1, 8))::bit(32)::int
FROM pg_control_system();
SQL
      docker exec fastploy-postgres-upgrade psql --username=fastploy --dbname=fastploy -qc 'ANALYZE' &&
      after="$(counts fastploy-postgres-upgrade)" &&
      { [ "$before" = "$after" ] || { diff <(echo "$before") <(echo "$after") >&2; false; }; }
  } || status=$?
  if [ "$status" -ne 0 ]; then
    rollback_major
    fail "Moving the database to PostgreSQL $new failed; the control plane runs again on $pgdata with the running release's files. Its backups work as before."
  fi
  docker stop --timeout 60 fastploy-postgres-upgrade >/dev/null
  docker rm --volumes fastploy-postgres-upgrade >/dev/null
  trap - INT TERM HUP
  rm -rf "$upgrade_work"
  upgraded_major="$new"
  old_pgdata="$volume${pgdata#/var/lib/postgresql}"
}
# Puts back what a move to a new major changed: the temporary PostgreSQL and its new directory go, the running
# release's files return, and the old containers start on the old directory.
rollback_major() {
  local target
  trap - INT TERM HUP
  docker rm --force --volumes fastploy-postgres-upgrade >/dev/null 2>&1 || true
  target="$(cat "$upgrade_work/target" 2>/dev/null || true)"
  case "$target" in
    "$(docker volume inspect --format '{{.Mountpoint}}' fastploy_postgres-data)"/*/docker) rm -rf "$target" ;;
  esac
  rm -rf "$upgrade_work"
  [ "${1:-}" = --keep-files ] || cp -p "$root/previous/"* "$root/"
  docker start "$(container_of postgres)" >/dev/null
  ready "$(container_of postgres)" || true
  docker start "$(container_of fastploy-worker)" "$(container_of fastploy)" >/dev/null
}
# A move stopped without its rollback, as by a reboot, leaves PostgreSQL stopped: start it on its old directory before
# anything else, and this deployment moves it again.
resume_interrupted_move() {
  [ -e "$upgrade_work/target" ] || return 0
  echo 'A move to a newer PostgreSQL major was interrupted: starting the control plane on its old data directory first.'
  rollback_major --keep-files
}
free_bytes() { df --output=avail -B1 "$1" | tail -1; }
container_of() {
  docker ps --all --quiet --filter label=com.docker.compose.project=fastploy \
    --filter "label=com.docker.compose.service=$1" | head -n 1
}
# Over TCP: the image's first start answers on its socket while it still sets the cluster up.
ready() {
  for _ in $(seq 1 120); do
    docker exec "$1" pg_isready --host=127.0.0.1 --username=fastploy >/dev/null 2>&1 && return 0
    sleep 1
  done
  docker logs --tail 30 "$1" >&2
  return 1
}

case "$mode" in
  upgrade)
    resume_interrupted_move
    "$root/backup.sh"
    postgres_major
    ;;
  --restore)
    # The newest base backup and the WAL archive to its end, into the new PostgreSQL before its first start.
    "${compose[@]}" create
    "$root/backup.sh" restore
    ;;
esac

"${compose[@]}" up --detach --wait --wait-timeout 600 --remove-orphans
# The backups before this one hold the old major's base backups, which PostgreSQL $upgraded_major cannot start: a base
# backup of the new cluster makes the point-in-time restore whole again at once.
if [ -n "$upgraded_major" ]; then
  "$root/backup.sh"
  echo "The database runs on PostgreSQL $upgraded_major. The old data directory stays for a rollback: delete" \
    "$old_pgdata once the control plane runs well."
fi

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
