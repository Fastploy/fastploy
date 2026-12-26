#!/usr/bin/env bash
# Starts each release a database's Version settings offer on the data an earlier release wrote, as an update does: the
# earlier one stops cleanly, and the offered one must serve that data and take a write. Run it for every image and every
# `updatesFrom` series added to a template (src/shared/templates/README.md).
set -euo pipefail

# From, to: the pairs the templates offer.
MYSQL=(
    "mysql:9.7.4@sha256:8fb11c38b3551e22d50adbb688f027f8ff4ea2d2445aa277c1cc97b4af85ec54 mysql:9.7.4.1@sha256:5f4a2cb7e07ec00c119d129fea05b4f6013017ff1967eec9754c33dbb076be96"
    "mysql:8.4.13@sha256:32e5836cf9530d670b55a27114f647c7d6bca27efacb87b47f83b41e7362c378 mysql:8.4.13.1@sha256:40cbe63f35f4ebcf8261d4bf3eceabce8a7d0043fef38b36315206a0c91a60ea"
    "mysql:8.4.13.1@sha256:40cbe63f35f4ebcf8261d4bf3eceabce8a7d0043fef38b36315206a0c91a60ea mysql:9.7.4.1@sha256:5f4a2cb7e07ec00c119d129fea05b4f6013017ff1967eec9754c33dbb076be96"
)
MARIADB=(
    "mariadb:12.3.3@sha256:2bdff1534a7e569fecaf4b10b66ad0d410806e382d9db29ba305448addda97c4 mariadb:12.3.4@sha256:b34e1f2b9d369e43e98f3345357ad009bbbe05ccba97c83f1ee616b6f614d021"
    "mariadb:11.8.10@sha256:f9c8e1499321d4fef75cd16828bfa6e64a108710ab50c27a27e27812f22afc24 mariadb:12.3.4@sha256:b34e1f2b9d369e43e98f3345357ad009bbbe05ccba97c83f1ee616b6f614d021"
)
MONGODB=("mongo:9.0.4@sha256:dc28ed5a9d0fc616903c3f463bb1e53b92b49f441721b91926e87d90bf957ce8 mongo:9.0.9@sha256:798193aa1672bb8afd04afd2d1cca5db88e9f2f4a269215e984fbb9ecebcdee5")
REDIS=("redis:8.10.2-alpine@sha256:3811787313eba226a2ef38658c6ccb91cd5e110edc89c37767de373120a0e5a0 redis:8.12.2-alpine@sha256:7c001f908c1ff6b7cb87fabf75dce17abea4de0f4a4a1e26d94a43a7c2a4ddb2")
CLICKHOUSE=("clickhouse/clickhouse-server:26.8.76.5@sha256:3aaf0caa693307e5ca94343823afd24d0f3f518eddf1b3ecf887c6283e396ea2 clickhouse/clickhouse-server:26.8.77.10@sha256:e00b541a7be72cdde2c25f683531b199cc595406ddb3439752659d488c0084be")

PREFIX="fastploy-database-update-$$"
ROWS=50000

cleanup() {
    docker ps -aq --filter "name=^${PREFIX}-" | xargs docker rm -fv >/dev/null 2>&1 || true
    docker volume ls -q --filter "name=^${PREFIX}-" | xargs docker volume rm >/dev/null 2>&1 || true
}
trap cleanup EXIT

sql() { docker exec "$1" "$2" -h127.0.0.1 -uroot -psecret -N -B app -e "$3" 2>/dev/null; }

start() {
    local engine="$1" name="$2" volume="$3" image="$4"
    case "$engine" in
    mysql) docker run -d --name "$name" -v "$volume:/var/lib/mysql" -e MYSQL_ROOT_PASSWORD=secret -e MYSQL_DATABASE=app "$image" ;;
    mariadb) docker run -d --name "$name" -v "$volume:/var/lib/mysql" -e MARIADB_AUTO_UPGRADE=1 -e MYSQL_ROOT_PASSWORD=secret -e MYSQL_DATABASE=app "$image" ;;
    mongodb) docker run -d --name "$name" -v "$volume:/data/db" -e MONGO_INITDB_ROOT_USERNAME=root -e MONGO_INITDB_ROOT_PASSWORD=secret "$image" ;;
    redis) docker run -d --name "$name" -v "$volume:/data" "$image" --requirepass secret --appendonly yes ;;
    clickhouse) docker run -d --name "$name" --ulimit nofile=262144:262144 -v "$volume:/var/lib/clickhouse" -e CLICKHOUSE_USER=root -e CLICKHOUSE_PASSWORD=secret "$image" ;;
    esac >/dev/null
}

query() {
    local engine="$1" name="$2" text="$3"
    case "$engine" in
    mysql | mariadb) sql "$name" "$engine" "$text" ;;
    mongodb) docker exec "$name" mongosh --quiet "mongodb://root:secret@127.0.0.1/app?authSource=admin" --eval "$text" ;;
    redis) docker exec "$name" redis-cli --no-auth-warning -a secret eval "$text" 0 ;;
    clickhouse) docker exec "$name" clickhouse-client --user root --password secret --multiquery --query "$text" ;;
    esac
}

# The words each engine takes: a check that it serves, the data, its sum, and one more row.
declare_words() {
    case "$1" in
    mysql | mariadb)
        READY="SELECT 1" EXPECTED="1"
        WRITE="SET SESSION $([ "$1" = mysql ] && echo cte_max_recursion_depth || echo max_recursive_iterations)=1000000; CREATE TABLE notes (id INT PRIMARY KEY, body VARCHAR(200), INDEX(body)); INSERT INTO notes WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n<$ROWS) SELECT n, SHA2(n, 256) FROM s"
        SUM="SELECT CONCAT(COUNT(*), ' ', SUM(CRC32(body))) FROM notes"
        MORE="INSERT INTO notes VALUES (0, 'after'); SELECT body FROM notes WHERE id = 0"
        ;;
    mongodb)
        READY="db.runCommand({ ping: 1 }).ok" EXPECTED="1"
        WRITE="db.notes.insertMany(Array.from({ length: $ROWS }, (_, n) => ({ _id: n + 1, body: 'note ' + n }))); db.notes.createIndex({ body: 1 })"
        SUM="const [t] = db.notes.aggregate([{ \$group: { _id: null, n: { \$sum: 1 }, s: { \$sum: '\$_id' } } }]).toArray(); print(t.n + ' ' + t.s)"
        MORE="db.notes.insertOne({ _id: 0, body: 'after' }); print(db.notes.findOne({ _id: 0 }).body)"
        ;;
    redis)
        READY="return redis.call('PING').ok" EXPECTED="PONG"
        WRITE="for n = 1, $ROWS do redis.call('SET', 'note:' .. n, n) end"
        SUM="local s = 0; for n = 1, $ROWS do s = s + redis.call('GET', 'note:' .. n) end; return redis.call('DBSIZE') .. ' ' .. s"
        MORE="redis.call('SET', 'after', 'after'); return redis.call('GET', 'after')"
        ;;
    clickhouse)
        READY="SELECT 1" EXPECTED="1"
        WRITE="CREATE TABLE notes (id UInt32, body String) ENGINE = MergeTree ORDER BY id; INSERT INTO notes SELECT number + 1, toString(cityHash64(number)) FROM numbers($ROWS)"
        SUM="SELECT concat(toString(count()), ' ', toString(sum(cityHash64(body)))) FROM notes WHERE id > 0"
        MORE="INSERT INTO notes VALUES (0, 'after'); SELECT body FROM notes WHERE id = 0"
        ;;
    esac
}

# Two answers a second apart: an image's temporary server for its first setup answers too, then stops.
wait_ready() {
    local engine="$1" name="$2" answers=0
    for _ in $(seq 1 180); do
        if [ "$(query "$engine" "$name" "$READY" 2>/dev/null)" = "$EXPECTED" ]; then answers=$((answers + 1)); else answers=0; fi
        [ "$answers" -lt 3 ] || return 0
        sleep 1
    done
    docker logs --tail 30 "$name" >&2
    printf 'error: %s did not serve\n' "$name" >&2
    return 1
}

prove() {
    local engine="$1" from="$2" to="$3" id="$4" before after
    local volume="${PREFIX}-${id}" old="${PREFIX}-${id}-from" new="${PREFIX}-${id}-to"
    declare_words "$engine"
    docker volume create "$volume" >/dev/null
    start "$engine" "$old" "$volume" "$from"
    wait_ready "$engine" "$old"
    query "$engine" "$old" "$WRITE" >/dev/null
    before="$(query "$engine" "$old" "$SUM")"
    docker stop -t 60 "$old" >/dev/null
    start "$engine" "$new" "$volume" "$to"
    wait_ready "$engine" "$new"
    after="$(query "$engine" "$new" "$SUM")"
    if [ "${before%% *}" != "$ROWS" ] || [ "$before" != "$after" ] || [ "$(query "$engine" "$new" "$MORE")" != "after" ]; then
        printf 'error: %s -> %s: "%s" before, "%s" after\n' "${from%@*}" "${to%@*}" "$before" "$after" >&2
        return 1
    fi
    printf 'ok: %s -> %s (%s)\n' "${from%@*}" "${to%@*}" "$after"
}

pids=()
names=()
prove_all() {
    local engine="$1" pair
    shift
    for pair in "$@"; do
        prove "$engine" "${pair% *}" "${pair#* }" "${#pids[@]}" &
        names+=("$pair")
        pids+=("$!")
    done
}
prove_all mysql "${MYSQL[@]}"
prove_all mariadb "${MARIADB[@]}"
prove_all mongodb "${MONGODB[@]}"
prove_all redis "${REDIS[@]}"
prove_all clickhouse "${CLICKHOUSE[@]}"

failed=0
for index in "${!pids[@]}"; do
    wait "${pids[$index]}" && continue
    printf 'error: failed: %s\n' "${names[$index]}" >&2
    failed=1
done
exit "$failed"
