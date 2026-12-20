#!/usr/bin/env bash
# Backs up the Fastploy control plane with restic to FP_CHECKPOINT_REMOTE/restic, encrypted with FP_CHECKPOINT_KEY,
# beside PostgreSQL's continuous WAL archive in FP_CHECKPOINT_REMOTE/wal, so its database can be restored
# to any moment of the last 7 days, and a lost host loses at most the last 30 seconds or so.
# The control plane keeps running: pg_dump reads a consistent snapshot, and pg_basebackup copies the running cluster.
#   backup.sh             back up the database and the data volume (deploy.sh runs this before every upgrade): a dump,
#                         and a base backup the WAL archive replays from
#   backup.sh scheduled   the same, then retention, a repository check that reads 5% of the data, a test restore of
#                         the dump, a test restore of the base backup and the archive to its end, and image cleanup
#   backup.sh wal-config  write the WAL archive's rclone configuration that PostgreSQL reads (deploy.sh runs this)
#   backup.sh restore [TIME]
#                         restore the control plane's database to TIME (anything `date -d` reads, such as
#                         '2026-12-08 03:00 UTC'), or to the end of the WAL archive without one, and its data volume,
#                         into the stopped PostgreSQL of this installation (deploy.sh --restore; deploy/README.md,
#                         "Restore to an earlier point"). The data it replaces is kept beside it.
#   backup.sh snapshots   list the backups
# Callers that write hold /opt/fastploy/deploy.lock: deploy.sh, and fastploy-backup.service through flock.
set -euo pipefail

root=/opt/fastploy
. "$root/runtime.env"
. "$root/images.env"
command -v restic >/dev/null || { apt-get update -qq && apt-get install -y -qq restic; }
# restic talks to the S3-compatible remote FP_CHECKPOINT_REMOTE names directly: R2 refuses the streamed uploads of
# restic's rclone backend. Its endpoint and keys come from the rclone configuration.
remote="$(RCLONE_CONFIG="$root/recovery/rclone.conf" rclone config dump | jq -c --arg name "${FP_CHECKPOINT_REMOTE%%:*}" '.[$name]')"
AWS_ACCESS_KEY_ID="$(jq -er .access_key_id <<<"$remote")"
AWS_SECRET_ACCESS_KEY="$(jq -er .secret_access_key <<<"$remote")"
repository="$(jq -er .endpoint <<<"$remote")/${FP_CHECKPOINT_REMOTE#*:}"
export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY RESTIC_REPOSITORY="s3:${repository%/}/restic"
export RESTIC_PASSWORD_FILE="$root/recovery/key" RESTIC_CACHE_DIR="$root/restic-cache"
# Every host backs up under one name, so retention and restores follow production when it moves hosts.
host=fastploy-control-plane
work="$root/backup-work"
volumes=(fastploy-storage)
# The WAL archive's rclone configuration (wal_config), mounted read-only into PostgreSQL as /run/fastploy-wal.
wal_dir="$root/wal"
# The WAL archive keeps 8 days, so a point in the last 7 days always has the daily base backup before it.
wal_keep=8d
# The container a restore recovers the database in, and the scratch container of the test restores.
recovery=fastploy-recovery
scratch=fastploy-restore-test

container() {
  docker ps --all --quiet --filter label=com.docker.compose.project=fastploy --filter "label=com.docker.compose.service=$1"
}
running() { docker ps --quiet --filter label=com.docker.compose.project=fastploy --filter "label=com.docker.compose.service=$1"; }
volume_path() { docker volume inspect --format '{{.Mountpoint}}' "fastploy_$1"; }
# Runs a PostgreSQL client in the given container as the control plane's database user.
psql_in() {
  local target="$1"
  shift
  docker exec -i "$target" sh -ec 'export PGPASSWORD="$(cat "$POSTGRES_PASSWORD_FILE")"; exec "$@"' sh "$@"
}
# The command PostgreSQL runs with in this installation (compose.yml), one argument a line.
postgres_command() { docker inspect --format '{{json .Config.Cmd}}' "$(container postgres)" | jq -r '.[]'; }
# A query's single value, as the database user, over the container's local socket.
query() { docker exec "$1" psql --username=fastploy --dbname=fastploy -tAc "$2"; }

# The WAL archive's rclone configuration: the backup bucket's remote, and "wal", a crypt remote over its wal/ path
# encrypted with FP_CHECKPOINT_KEY, as restic encrypts the backups. File names stay readable (WAL names say nothing),
# so retention can go by them. PostgreSQL runs as UID 70 in its image, and alone reads it.
wal_config() {
  local password
  password="$(rclone obscure - <"$root/recovery/key")"
  install -d -m 0700 -o 70 -g 70 "$wal_dir"
  (
    umask 077
    {
      cat "$root/recovery/rclone.conf"
      printf '\n[wal]\ntype = crypt\nremote = %s/wal\npassword = %s\n' "${FP_CHECKPOINT_REMOTE%/}" "$password"
      printf 'filename_encryption = off\ndirectory_name_encryption = false\n'
    } >"$wal_dir/rclone.conf.new"
  )
  chown 70:70 "$wal_dir/rclone.conf.new"
  mv "$wal_dir/rclone.conf.new" "$wal_dir/rclone.conf"
}
wal() { rclone --config "$wal_dir/rclone.conf" "$@"; }

backup() {
  local postgres paths
  postgres="$(running postgres)"
  [ -n "$postgres" ] || { echo 'PostgreSQL is not running.' >&2; exit 1; }
  # A wrong FP_CHECKPOINT_KEY cannot open the repository, and init refuses one that exists: nothing is written.
  restic cat config >/dev/null 2>&1 || restic init
  rm -rf "$work"
  install -d -m 0700 "$work"
  # Usage history is left out: charts start over after a restore, and backups stay small.
  psql_in "$postgres" pg_dump --username=fastploy --format=custom \
    '--exclude-table-data="ServerMetric"' '--exclude-table-data="AppMetric"' fastploy >"$work/fastploy.dump" </dev/null
  # The base backup a point-in-time restore starts from. It carries the WAL it needs (--wal-method=fetch), so it
  # also restores alone, to the moment it ended.
  psql_in "$postgres" pg_basebackup --username=fastploy --pgdata=- --format=tar --wal-method=fetch \
    --checkpoint=fast >"$work/base.tar" </dev/null
  paths=("$work")
  for name in "${volumes[@]}"; do paths+=("$(volume_path "$name")"); done
  # The major version tag lets a restore refuse a base backup its PostgreSQL cannot start.
  restic backup --quiet --host "$host" --tag control-plane \
    --tag "postgres-$(docker exec "$postgres" sh -c 'echo "$PG_MAJOR"')" "${paths[@]}"
  rm -rf "$work"
}

# Fails when PostgreSQL archives its WAL and its last attempt failed: the worker pages for it every minute too
# (control-plane-health.service.ts).
archive_check() {
  local failing
  failing="$(query "$(running postgres)" "SELECT current_setting('archive_mode') <> 'off' AND last_failed_time IS NOT NULL
    AND last_failed_time > coalesce(last_archived_time, '-infinity') FROM pg_stat_archiver")"
  [ "$failing" = f ] || { echo 'PostgreSQL cannot archive its WAL: see pg_stat_archiver and its log.' >&2; exit 1; }
}

# Starts a scratch PostgreSQL of the release's image, without a network, and waits until it answers.
start_scratch() {
  docker rm --force --volumes "$scratch" >/dev/null 2>&1 || true
  docker run --detach --name "$scratch" "$@" -e POSTGRES_USER=fastploy -e POSTGRES_DB=fastploy \
    -e POSTGRES_PASSWORD=restore-test "$POSTGRES_IMAGE" >/dev/null
  for _ in $(seq 1 60); do
    docker exec "$scratch" pg_isready --host=127.0.0.1 --username=fastploy >/dev/null 2>&1 && return 0
    sleep 1
  done
}

# Restores the newest backup into a scratch PostgreSQL and checks that it holds the migrations, and Organizations
# when production has any, so a backup that cannot be restored, or restores empty, fails within hours, not on the
# day it is needed.
test_restore() {
  local migrations organizations live
  start_scratch --network none
  restic dump --host "$host" latest "$work/fastploy.dump" |
    docker exec -i "$scratch" pg_restore --username=fastploy --dbname=fastploy --no-owner --exit-on-error --single-transaction
  migrations="$(query "$scratch" 'SELECT count(*) FROM "_prisma_migrations"')"
  organizations="$(query "$scratch" 'SELECT count(*) FROM "organization"')"
  # --volumes: the image's anonymous data volume would otherwise stay behind after every test.
  docker rm --force --volumes "$scratch" >/dev/null
  [ "$migrations" -gt 0 ] || { echo 'The restored backup has no migrations.' >&2; exit 1; }
  live="$(query "$(running postgres)" 'SELECT count(*) FROM "organization"' </dev/null)"
  [ "$organizations" -gt 0 ] || [ "$live" -eq 0 ] || { echo 'The restored backup has no Organizations.' >&2; exit 1; }
}

# Restores the newest base backup with the WAL archive to its end in a scratch PostgreSQL, which never archives, and
# checks that its last commit is under 2 minutes old: production commits every 15 seconds (the worker's heartbeat),
# so an older one means the archive lags or has a gap. This proves the recovery point every 6 hours.
test_point_in_time() {
  local age log postgres since
  # The archive holds a file finished after this moment within archive_timeout (30 s) while anything commits.
  postgres="$(running postgres)"
  since="$(query "$postgres" 'SELECT clock_timestamp()')"
  for _ in $(seq 1 60); do
    [ "$(query "$postgres" "SELECT coalesce(last_archived_time > '$since', false) FROM pg_stat_archiver")" = f ] || break
    sleep 2
  done
  docker rm --force --volumes "$scratch" >/dev/null 2>&1 || true
  # Production's own settings (a standby needs max_connections at least the primary's), and never an archive.
  mapfile -t command < <(postgres_command)
  docker create --name "$scratch" --volume "$wal_dir:/run/fastploy-wal:ro" "$POSTGRES_IMAGE" \
    "${command[@]}" -c archive_mode=off >/dev/null
  restic dump --host "$host" latest "$work/base.tar" | unpack "$scratch"
  docker start "$scratch" >/dev/null
  recovered "$scratch" || { docker rm --force --volumes "$scratch" >/dev/null; exit 1; }
  age="$(query "$scratch" 'SELECT coalesce(round(extract(epoch FROM clock_timestamp() - pg_last_xact_replay_timestamp())), -1)')"
  log="$(docker logs --tail 20 "$scratch" 2>&1)"
  docker rm --force --volumes "$scratch" >/dev/null
  echo "The base backup and the WAL archive restore to ${age} s ago."
  [ "$age" -ge 0 ] && [ "$age" -lt 120 ] || {
    echo "$log" >&2
    echo "The WAL archive ends ${age} s ago, or replays no commit: it lags or has a gap." >&2
    exit 1
  }
}

# Unpacks a base backup from standard input into the data directory of the (stopped) container's volume, to recover
# from the WAL archive at its next start. Whatever the directory held is kept beside it, never deleted.
unpack() {
  docker run --rm --interactive --volumes-from "$1" --user root --network none --entrypoint sh "$POSTGRES_IMAGE" -ec '
    if [ -n "$(ls -A "$PGDATA" 2>/dev/null)" ]; then mv "$PGDATA" "$PGDATA.before-restore-$(date -u +%Y%m%dT%H%M%SZ)"; fi
    install -d -m 0700 -o postgres -g postgres "$PGDATA"
    tar -x -C "$PGDATA"
    chown -R postgres:postgres "$PGDATA"
    touch "$PGDATA/recovery.signal"'
}

# Waits until the container's PostgreSQL finished recovering and promoted; fails when it stopped instead, as when the
# target is outside what the backups hold. Replaying 6 hours of WAL takes minutes; the wait allows 2 hours.
recovered() {
  local state
  for _ in $(seq 1 3600); do
    [ "$(docker inspect --format '{{.State.Running}}' "$1")" = true ] || {
      docker logs --tail 30 "$1" >&2
      echo 'PostgreSQL stopped before it finished recovering.' >&2
      return 1
    }
    state="$(query "$1" 'SELECT pg_is_in_recovery()' 2>/dev/null || true)"
    [ "$state" = f ] && return 0
    sleep 2
  done
  echo 'PostgreSQL did not finish recovering within 2 hours.' >&2
  return 1
}

# The newest snapshot taken at or before TIME (seconds since the epoch), or the newest without one.
snapshot_at() {
  local target="$1" best='' best_at=0 at id time
  [ -n "$target" ] || { restic snapshots --host "$host" --json | jq -er 'max_by(.time).id'; return; }
  while read -r time id; do
    at="$(date -u -d "$time" +%s)"
    if [ "$at" -le "$target" ] && [ "$at" -gt "$best_at" ]; then best="$id" best_at="$at"; fi
  done < <(restic snapshots --host "$host" --json | jq -r '.[] | "\(.time) \(.id)"')
  [ -n "$best" ] || { echo 'No backup is older than that time.' >&2; exit 1; }
  echo "$best"
}

restore() {
  local postgres target='' snapshot major settings=()
  postgres="$(container postgres)"
  [ -n "$postgres" ] || { echo "PostgreSQL's container is missing: create it first (deploy.sh does)." >&2; exit 1; }
  [ -z "$(running postgres)" ] || { echo 'Stop the control plane first, PostgreSQL included.' >&2; exit 1; }
  if [ -n "${1:-}" ]; then
    target="$(date -u -d "$1" +%s)"
    settings=(-c "recovery_target_time=$(date -u -d "@$target" '+%Y-%m-%d %H:%M:%S+00')")
  fi
  snapshot="$(snapshot_at "$target")"
  restic ls --host "$host" "$snapshot" "$work/base.tar" | grep -F "$work/base.tar" >/dev/null || {
    echo "Backup $snapshot predates base backups: restore its dump ($work/fastploy.dump) with pg_restore." >&2
    exit 1
  }
  # A base backup starts only on its own PostgreSQL major; backups untagged predate PostgreSQL 19.
  major="$(docker run --rm --network none --entrypoint sh "$POSTGRES_IMAGE" -c 'echo "$PG_MAJOR"')"
  restic snapshots --host "$host" --json "$snapshot" | jq -e --arg tag "postgres-$major" '.[0].tags | index($tag)' >/dev/null || {
    echo "Backup $snapshot was taken on another PostgreSQL major than $major: restore its dump ($work/fastploy.dump)" \
      'with pg_restore (deploy/README.md, "PostgreSQL major versions").' >&2
    exit 1
  }
  echo "Restoring from backup $snapshot, then the WAL archive to ${1:-its end}."
  restic dump --host "$host" "$snapshot" "$work/base.tar" | unpack "$postgres"
  # PostgreSQL recovers with the installation's own settings, archive_command included, so the new timeline it
  # starts is archived from its first file; it promotes at the target, or once the archive has no next file.
  mapfile -t command < <(postgres_command)
  docker rm --force "$recovery" >/dev/null 2>&1 || true
  docker run --detach --name "$recovery" --volumes-from "$postgres" "$POSTGRES_IMAGE" \
    "${command[@]}" "${settings[@]}" -c recovery_target_action=promote >/dev/null
  recovered "$recovery" || exit 1
  echo "Recovered: the last commit restored is from $(query "$recovery" 'SELECT pg_last_xact_replay_timestamp()')."
  docker stop --timeout 120 "$recovery" >/dev/null
  docker rm "$recovery" >/dev/null
  restore_volumes "$snapshot"
}

restore_volumes() {
  local includes=()
  for name in "${volumes[@]}"; do includes+=(--include "$(volume_path "$name")"); done
  restic restore "$1" --host "$host" --target / "${includes[@]}"
}

case "${1:-}" in
  '') backup ;;
  scheduled)
    backup
    restic forget --quiet --host "$host" --group-by host --keep-last 10 --keep-daily 14 --keep-weekly 8 --prune
    # The upload time R2 lists is the segment's archive time; rclone's own modtime costs a request per segment, an hour
    # under the deploy lock for a week of segments.
    wal delete --use-server-modtime --min-age "$wal_keep" wal:
    restic check --quiet --read-data-subset=5%
    test_restore
    test_point_in_time
    archive_check
    docker image prune --all --force >/dev/null
    ;;
  wal-config) wal_config ;;
  restore) restore "${2:-}" ;;
  snapshots) restic snapshots --host "$host" ;;
  *)
    echo 'Usage: backup.sh [scheduled|wal-config|restore [TIME]|snapshots]' >&2
    exit 2
    ;;
esac
