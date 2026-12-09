#!/usr/bin/env bash
# Upgrades a PostgreSQL data directory to this image's major in place, as the Agent's upgrade task runs
# it on a copy of the database's Volume, with the database stopped:
#
#   fastploy-upgrade-postgres --from ROOT [-c NAME=VALUE ...] -- [-c NAME=VALUE ...]
#
# ROOT is the old major's Fastploy base image, mounted read-only (its binaries are ROOT/usr/lib/postgresql/<old>/bin).
# The settings before `--` are the old server's, those after it the new server's: the extensions' search paths and
# preloaded libraries, so each server loads its own major's extension images. PGDATA is the data directory and
# POSTGRES_USER the role that made it.
#
# 1. The old server starts once and stops cleanly, which also finishes a recovery, and its template0 tells the
#    encoding and locale the new cluster gets; its control file, the data checksums and the WAL segment size.
# 2. initdb makes the new cluster beside it on the same filesystem, then `pg_upgrade --link` moves the data over.
# 3. The configuration files come across, the new server starts on a socket only, runs the extension updates
#    pg_upgrade wrote, if any, and ANALYZE in stages for what lacks statistics (vacuumdb --analyze-in-stages
#    --missing-stats-only: pg_upgrade keeps the rest), then stops.
# 4. The new directory takes PGDATA's place and the old one is deleted: its files are the new one's, linked.
#
# Any failure exits non-zero. Until pg_upgrade links the data, the old cluster is as it was and a new attempt starts
# over; after that only the copy taken before (the pre-upgrade snapshot) brings it back.
set -Eeuo pipefail

fail() {
    echo "fastploy-upgrade-postgres: $*" >&2
    exit 1
}

from=""
old_settings=()
new_settings=()
side=old
while [ $# -gt 0 ]; do
    case "$1" in
    --from)
        from=${2:?--from needs the image root of the old major}
        shift 2
        ;;
    --)
        side=new
        shift
        ;;
    -c)
        [ $# -ge 2 ] || fail "-c needs NAME=VALUE"
        case "$2" in *=*) ;; *) fail "-c $2 is not NAME=VALUE" ;; esac
        if [ "$side" = old ]; then old_settings+=("$2"); else new_settings+=("$2"); fi
        shift 2
        ;;
    *) fail "unknown argument $1" ;;
    esac
done
[ -n "$from" ] || fail "usage: fastploy-upgrade-postgres --from ROOT [-c NAME=VALUE ...] -- [-c NAME=VALUE ...]"
: "${PGDATA:?PGDATA is unset}"
: "${POSTGRES_USER:?POSTGRES_USER is unset}"
[ -f "$PGDATA/PG_VERSION" ] || fail "$PGDATA holds no PostgreSQL data directory"

new_major=${PG_MAJOR:?PG_MAJOR is unset: run on a Fastploy PostgreSQL base}
old_major=$(cat "$PGDATA/PG_VERSION")
[ "$old_major" -lt "$new_major" ] || fail "the data directory is PostgreSQL $old_major, not older than $new_major"
old_bin="$from/usr/lib/postgresql/$old_major/bin"
new_bin="/usr/lib/postgresql/$new_major/bin"
[ -x "$old_bin/postgres" ] || fail "$from is not a PostgreSQL $old_major image: $old_bin/postgres is missing"

parent=$(dirname "$PGDATA")
new_data="$parent/.upgrade-$new_major"
old_kept="$parent/.upgraded-from-$old_major"
[ ! -e "$old_kept" ] || fail "$old_kept is left from an earlier upgrade that did not finish"
if [ -e "$new_data" ]; then
    # pg_upgrade renames the old control file once it linked the data, after which only a copy taken before helps.
    [ -f "$PGDATA/global/pg_control" ] || fail "an earlier upgrade already linked $PGDATA"
    rm -rf "$new_data"
fi

work=$(mktemp -d /tmp/fastploy-upgrade.XXXXXX)
cd "$work"

# PostgreSQL's programs refuse a user without a name, as a database container's uid may be: the official image's
# entrypoint gives it one the same way.
if ! getent passwd "$(id -u)" >/dev/null; then
    for wrapper in /usr/lib/*/libnss_wrapper.so /usr/lib/libnss_wrapper.so; do
        [ -s "$wrapper" ] || continue
        export LD_PRELOAD="$wrapper" NSS_WRAPPER_PASSWD="$work/passwd" NSS_WRAPPER_GROUP="$work/group"
        printf 'postgres:x:%s:%s:PostgreSQL:%s:/bin/false\n' "$(id -u)" "$(id -g)" "$PGDATA" >"$NSS_WRAPPER_PASSWD"
        printf 'postgres:x:%s:\n' "$(id -g)" >"$NSS_WRAPPER_GROUP"
        break
    done
fi

printf 'local all all trust\n' >"$work/pg_hba.conf"

# A server's configuration for the upgrade: its data directory's own, then a socket in $work only, local trust, and
# the settings given, each quoted as postgresql.conf quotes.
write_config() {
    local file=$1 data=$2
    shift 2
    {
        printf "include '%s/postgresql.conf'\n" "$data"
        printf "listen_addresses = ''\nunix_socket_directories = '%s'\nhba_file = '%s/pg_hba.conf'\n" "$work" "$work"
        local setting value quote="'"
        for setting in "$@"; do
            value=${setting#*=}
            printf "%s = '%s'\n" "${setting%%=*}" "${value//$quote/$quote$quote}"
        done
    } >"$file"
}

psql_at() {
    "$new_bin/psql" -X -q -v ON_ERROR_STOP=1 -h "$work" -U "$POSTGRES_USER" "$@"
}

echo "Upgrading PostgreSQL $old_major to $new_major in $PGDATA"

# 1. The old cluster, stopped cleanly, and what the new one must match.
write_config "$work/old.conf" "$PGDATA" "${old_settings[@]}"
"$old_bin/pg_ctl" -D "$PGDATA" -o "-c config_file=$work/old.conf" -l "$work/old.log" -w -t 3600 start >/dev/null ||
    { cat "$work/old.log" >&2; fail "PostgreSQL $old_major did not start"; }
template0=$(psql_at -d template1 -At -F'|' -c \
    "SELECT pg_encoding_to_char(encoding), datlocprovider, datcollate, datctype, coalesce(datlocale, ''),
            coalesce(daticurules, '') FROM pg_database WHERE datname = 'template0'")
IFS='|' read -r encoding provider collate ctype locale rules <<<"$template0"
"$old_bin/pg_ctl" -D "$PGDATA" -m fast -w -t 3600 stop >/dev/null
control=$("$old_bin/pg_controldata" "$PGDATA")
checksums=$(sed -n 's/^Data page checksum version: *//p' <<<"$control")
segment=$(sed -n 's/^Bytes per WAL segment: *//p' <<<"$control")

# 2. The new cluster, then the data moved over by hard links.
initdb_args=(-D "$new_data" -U "$POSTGRES_USER" --auth=trust --encoding="$encoding" --lc-collate="$collate"
    --lc-ctype="$ctype" --wal-segsize="$((segment / 1024 / 1024))")
case "$provider" in
c) initdb_args+=(--locale-provider=libc) ;;
i) initdb_args+=(--locale-provider=icu --icu-locale="$locale") ;;
b) initdb_args+=(--locale-provider=builtin --builtin-locale="$locale") ;;
*) fail "template0 has the unknown locale provider $provider" ;;
esac
[ -z "$rules" ] || initdb_args+=(--icu-rules="$rules")
if [ "$checksums" = 0 ]; then initdb_args+=(--no-data-checksums); else initdb_args+=(--data-checksums); fi
"$new_bin/initdb" "${initdb_args[@]}" >"$work/initdb.log" 2>&1 || { cat "$work/initdb.log" >&2; fail "initdb failed"; }
write_config "$work/new.conf" "$new_data" "${new_settings[@]}"
if ! "$new_bin/pg_upgrade" --link --jobs="$(nproc)" -b "$old_bin" -B "$new_bin" -d "$PGDATA" -D "$new_data" \
    -U "$POSTGRES_USER" --socketdir="$work" -o "-c config_file=$work/old.conf" -O "-c config_file=$work/new.conf"; then
    find "$new_data/pg_upgrade_output.d" -name '*.log' -exec tail -n 40 {} + >&2 2>/dev/null || true
    fail "pg_upgrade failed"
fi

# 3. The configuration as it was, extensions brought up to date, and statistics where pg_upgrade kept none.
for file in postgresql.conf postgresql.auto.conf pg_hba.conf pg_ident.conf; do
    [ ! -f "$PGDATA/$file" ] || cp -p "$PGDATA/$file" "$new_data/$file"
done
"$new_bin/pg_ctl" -D "$new_data" -o "-c config_file=$work/new.conf" -l "$work/new.log" -w -t 3600 start >/dev/null ||
    { cat "$work/new.log" >&2; fail "PostgreSQL $new_major did not start after the upgrade"; }
[ ! -f "$work/update_extensions.sql" ] || psql_at -d template1 -f "$work/update_extensions.sql"
"$new_bin/vacuumdb" -h "$work" -U "$POSTGRES_USER" --all --analyze-in-stages --missing-stats-only
psql_at -d template1 -At -c "SELECT 'Now running ' || version()"
"$new_bin/pg_ctl" -D "$new_data" -m fast -w -t 3600 stop >/dev/null

# 4. The new directory in PGDATA's place; the old one's files are the new one's, so deleting it frees little.
mv "$PGDATA" "$old_kept"
mv "$new_data" "$PGDATA"
rm -rf "$old_kept"
sync
echo "Upgraded PostgreSQL $old_major to $new_major"
