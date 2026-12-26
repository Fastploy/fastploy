#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
RUNNER_IMAGE="${FASTPLOY_BACKUP_E2E_IMAGE:-fastploy-backup-runner:verification}"
# Each engine defaults to its template's image; set an image and its version to prove another series.
MYSQL_IMAGE="${FASTPLOY_BACKUP_E2E_MYSQL_IMAGE:-mysql:9.7.4.1@sha256:5f4a2cb7e07ec00c119d129fea05b4f6013017ff1967eec9754c33dbb076be96}"
MYSQL_VERSION="${FASTPLOY_BACKUP_E2E_MYSQL_VERSION:-9.7}"
MARIADB_IMAGE="${FASTPLOY_BACKUP_E2E_MARIADB_IMAGE:-mariadb:12.3.4@sha256:b34e1f2b9d369e43e98f3345357ad009bbbe05ccba97c83f1ee616b6f614d021}"
MARIADB_VERSION="${FASTPLOY_BACKUP_E2E_MARIADB_VERSION:-12.3}"
MONGO_IMAGE="${FASTPLOY_BACKUP_E2E_MONGO_IMAGE:-mongo:9.0.9@sha256:798193aa1672bb8afd04afd2d1cca5db88e9f2f4a269215e984fbb9ecebcdee5}"
MONGO_VERSION="${FASTPLOY_BACKUP_E2E_MONGO_VERSION:-9.0}"
CLICKHOUSE_IMAGE="clickhouse/clickhouse-server:26.8.77.10@sha256:e00b541a7be72cdde2c25f683531b199cc595406ddb3439752659d488c0084be"
SUFFIX="${$}"
NETWORK="fastploy-backup-e2e-${SUFFIX}"
OBJECT_STORAGE="fastploy-backup-storage-${SUFFIX}"
POSTGRES="fastploy-backup-postgres-${SUFFIX}"
MYSQL="fastploy-backup-mysql-${SUFFIX}"
MARIADB="fastploy-backup-mariadb-${SUFFIX}"
MONGO="fastploy-backup-mongo-${SUFFIX}"
CLICKHOUSE="fastploy-backup-clickhouse-${SUFFIX}"
WORK_DIR="$(mktemp -d)"

cleanup() {
    docker rm -f "$OBJECT_STORAGE" "$POSTGRES" "$MYSQL" "$MARIADB" "$MONGO" "$CLICKHOUSE" >/dev/null 2>&1 || true
    docker network rm "$NETWORK" >/dev/null 2>&1 || true
    rm -rf "$WORK_DIR"
}
trap cleanup EXIT

# Over the network: the image's temporary server for its first setup listens only on localhost, and then restarts.
clickhouse() {
    docker exec "$CLICKHOUSE" clickhouse-client --host "$CLICKHOUSE" --user backup --password database-secret --query "$1"
}

wait_for() {
    local label="$1"
    shift
    for _ in $(seq 1 90); do
        if "$@" >/dev/null 2>&1; then
            return
        fi
        sleep 2
    done
    printf 'error: %s did not become ready\n' "$label" >&2
    return 1
}

create_spec() {
    local file_name="$1" action="$2" engine="$3" run_id="$4" artifact_id="$5"
    local host="$6" port="$7" database="$8" username="$9" password="${10}" version="${11}" auth_source="${12:-}"
    jq -n \
        --arg action "$action" --arg engine "$engine" --arg runId "$run_id" --arg artifactId "$artifact_id" \
        --arg host "$host" --argjson port "$port" --arg database "$database" --arg username "$username" \
        --arg password "$password" --arg version "$version" --arg authSource "$auth_source" \
        '{
            version: 1,
            action: $action,
            engine: $engine,
            organizationId: "e2e-organization",
            computeId: "e2e-compute",
            environmentId: "e2e-environment",
            policyId: ("e2e-" + ($engine | ascii_downcase)),
            runId: $runId,
            artifactId: $artifactId,
            objectKey: ("organizations/e2e-organization/backup-policies/e2e-" + ($engine | ascii_downcase) + "/runs/backup/artifact.data"),
            recoveryKey: "e2e-recovery-key-with-enough-entropy",
            database: {
                host: $host,
                port: $port,
                name: $database,
                sourceName: $database,
                username: $username,
                password: $password,
                version: $version,
                sslMode: "disable",
                authSource: $authSource
            },
            storage: {
                endpoint: "http://storage:9090",
                region: "us-east-1",
                bucket: "fastploy-backups",
                accessKey: "fastploy-test",
                secretKey: "fastploy-test-secret",
                usePathStyle: true,
                skipTlsVerify: false
            }
        }' >"$file_name"
    chmod 0644 "$file_name"
}

run_runner() {
    local spec="$1"
    docker run --rm --network "$NETWORK" \
        --mount "type=bind,source=${spec},target=/run/fastploy/spec.json,readonly" \
        "$RUNNER_IMAGE"
}

verify_result() {
    local output="$1" action="$2"
    jq -e --arg action "$action" '.status == "COMPLETED" and .action == $action and .durationMs >= 0' <<<"$output" >/dev/null
}

verify_engine() {
    local engine="$1" host="$2" port="$3" database="$4" username="$5" password="$6" version="$7" auth_source="$8"
    local artifact_id spec output
    artifact_id="$(uuidgen | tr '[:upper:]' '[:lower:]')"
    spec="$WORK_DIR/${engine}-backup.json"

    create_spec "$spec" BACKUP "$engine" backup "$artifact_id" "$host" "$port" "$database" "$username" "$password" "$version" "$auth_source"
    output="$(run_runner "$spec")"
    verify_result "$output" BACKUP
    jq -e '.storedBytes > 0 and .rawBytes > 0 and (.sha256 | length) == 64 and .objectCount > 0' <<<"$output" >/dev/null

    case "$engine" in
        POSTGRESQL)
            docker exec -e PGPASSWORD="$password" "$POSTGRES" psql -U "$username" -d "$database" -v ON_ERROR_STOP=1 \
                -c "TRUNCATE items; INSERT INTO items VALUES (2, 'mutated');" >/dev/null
            ;;
        MYSQL)
            docker exec "$MYSQL" mysql -u"$username" -p"$password" "$database" \
                -e "TRUNCATE items; INSERT INTO items VALUES (2, 'mutated');" >/dev/null
            ;;
        MARIADB)
            docker exec "$MARIADB" mariadb -u"$username" -p"$password" "$database" \
                -e "TRUNCATE items; INSERT INTO items VALUES (2, 'mutated');" >/dev/null
            ;;
        MONGODB)
            docker exec "$MONGO" mongosh --quiet -u "$username" -p "$password" --authenticationDatabase "$auth_source" \
                --eval "db.getSiblingDB('${database}').items.deleteMany({}); db.getSiblingDB('${database}').items.insertOne({_id: 2, value: 'mutated'}); db.getSiblingDB('${database}').after_backup.insertOne({_id: 1});" >/dev/null
            ;;
        CLICKHOUSE)
            clickhouse "TRUNCATE TABLE app.items"
            clickhouse "INSERT INTO app.items VALUES (2, 'mutated')"
            clickhouse "DROP TABLE app.totals_mv"
            ;;
    esac

    spec="$WORK_DIR/${engine}-restore.json"
    create_spec "$spec" RESTORE "$engine" restore "$artifact_id" "$host" "$port" "$database" "$username" "$password" "$version" "$auth_source"
    output="$(run_runner "$spec")"
    verify_result "$output" RESTORE

    case "$engine" in
        POSTGRESQL)
            [[ "$(docker exec -e PGPASSWORD="$password" "$POSTGRES" psql -U "$username" -d "$database" -Atc "SELECT id || ':' || value FROM items ORDER BY id;")" == "1:original-✓" ]]
            ;;
        MYSQL)
            [[ "$(docker exec "$MYSQL" mysql -N -u"$username" -p"$password" "$database" -e "SELECT CONCAT(id, ':', value) FROM items ORDER BY id;" 2>/dev/null)" == "1:original-✓" ]]
            ;;
        MARIADB)
            [[ "$(docker exec "$MARIADB" mariadb -N -u"$username" -p"$password" "$database" -e "SELECT CONCAT(id, ':', value) FROM items ORDER BY id;" 2>/dev/null)" == "1:original-✓" ]]
            ;;
        MONGODB)
            [[ "$(docker exec "$MONGO" mongosh --quiet -u "$username" -p "$password" --authenticationDatabase "$auth_source" --eval "db.getSiblingDB('${database}').items.findOne({_id: 1}).value")" == "original-✓" ]]
            # The restore replaces the database: a collection made after the Backup is gone.
            [[ "$(docker exec "$MONGO" mongosh --quiet -u "$username" -p "$password" --authenticationDatabase "$auth_source" --eval "db.getSiblingDB('${database}').getCollectionNames().join(',')")" == "items" ]]
            ;;
        CLICKHOUSE)
            # The table, the materialized view's own rows and the other database come back, counted once.
            [[ "$(clickhouse "SELECT concat(toString(id), ':', value) FROM app.items ORDER BY id")" == "1:original-✓" ]]
            [[ "$(clickhouse "SELECT sum(total) FROM app.totals_mv")" == "1" ]]
            [[ "$(clickhouse "SELECT count() FROM default.events")" == "3" ]]
            clickhouse "INSERT INTO app.items VALUES (3, 'after restore')"
            [[ "$(clickhouse "SELECT sum(total) FROM app.totals_mv")" == "2" ]]
            ;;
    esac
    printf '%s backup and restore passed\n' "$engine"
}

docker network create "$NETWORK" >/dev/null
# S3Mock (Apache-2.0) stands in for the customer's object storage and needs no credentials.
docker run -d --name "$OBJECT_STORAGE" --network "$NETWORK" --network-alias storage \
    adobe/s3mock:latest@sha256:ab01a6946750f451ca215a47e91030695b260e4003b8a5a6201d25029b8fca92 >/dev/null
wait_for "object storage" docker run --rm --network "$NETWORK" curlimages/curl:8.19.0 -fsS http://storage:9090/
docker run --rm --network "$NETWORK" curlimages/curl:8.19.0 -fsS -X PUT http://storage:9090/fastploy-backups >/dev/null

docker run -d --name "$POSTGRES" --network "$NETWORK" \
    -e POSTGRES_DB=app -e POSTGRES_USER=backup -e POSTGRES_PASSWORD=database-secret postgres:18.7@sha256:a47637053e65dc7112aeb7353feb8b87954982ad5fd4524908c284d90d71b5e3 >/dev/null
docker run -d --name "$MYSQL" --network "$NETWORK" \
    -e MYSQL_DATABASE=app -e MYSQL_USER=backup -e MYSQL_PASSWORD=database-secret -e MYSQL_ROOT_PASSWORD=root-secret "$MYSQL_IMAGE" >/dev/null
docker run -d --name "$MARIADB" --network "$NETWORK" \
    -e MARIADB_DATABASE=app -e MARIADB_USER=backup -e MARIADB_PASSWORD=database-secret -e MARIADB_ROOT_PASSWORD=root-secret "$MARIADB_IMAGE" >/dev/null
docker run -d --name "$MONGO" --network "$NETWORK" \
    -e MONGO_INITDB_ROOT_USERNAME=backup -e MONGO_INITDB_ROOT_PASSWORD=database-secret "$MONGO_IMAGE" mongod --bind_ip 0.0.0.0 >/dev/null
docker run -d --name "$CLICKHOUSE" --network "$NETWORK" \
    -e CLICKHOUSE_DB=app -e CLICKHOUSE_USER=backup -e CLICKHOUSE_PASSWORD=database-secret "$CLICKHOUSE_IMAGE" >/dev/null

wait_for PostgreSQL docker exec -e PGPASSWORD=database-secret "$POSTGRES" pg_isready -h 127.0.0.1 -U backup -d app
wait_for MySQL docker exec "$MYSQL" mysql -ubackup -pdatabase-secret app -e 'SELECT 1'
wait_for MariaDB docker exec "$MARIADB" mariadb -ubackup -pdatabase-secret app -e 'SELECT 1'
wait_for MongoDB docker exec "$MONGO" mongosh --quiet -u backup -p database-secret --authenticationDatabase admin --eval 'db.adminCommand({ping: 1})'
wait_for ClickHouse clickhouse "SELECT 1"

docker exec -e PGPASSWORD=database-secret "$POSTGRES" psql -U backup -d app -v ON_ERROR_STOP=1 \
    -c "CREATE TABLE items (id integer PRIMARY KEY, value text NOT NULL); INSERT INTO items VALUES (1, 'original-✓');" >/dev/null
docker exec "$MYSQL" mysql -ubackup -pdatabase-secret app \
    -e "CREATE TABLE items (id INT PRIMARY KEY, value VARCHAR(255) NOT NULL); INSERT INTO items VALUES (1, 'original-✓');" 2>/dev/null
docker exec "$MARIADB" mariadb -ubackup -pdatabase-secret app \
    -e "CREATE TABLE items (id INT PRIMARY KEY, value VARCHAR(255) NOT NULL); INSERT INTO items VALUES (1, 'original-✓');" 2>/dev/null
docker exec "$MONGO" mongosh --quiet -u backup -p database-secret --authenticationDatabase admin \
    --eval "db.getSiblingDB('app').items.insertOne({_id: 1, value: 'original-✓'});" >/dev/null
clickhouse "CREATE TABLE app.items (id UInt32, value String) ENGINE = MergeTree ORDER BY id"
clickhouse "CREATE MATERIALIZED VIEW app.totals_mv ENGINE = SummingMergeTree ORDER BY tuple() AS SELECT count() AS total FROM app.items"
clickhouse "INSERT INTO app.items VALUES (1, 'original-✓')"
clickhouse "CREATE TABLE default.events (at DateTime, name LowCardinality(String)) ENGINE = MergeTree ORDER BY at"
clickhouse "INSERT INTO default.events SELECT now() - number, 'visit' FROM numbers(3)"

verify_engine POSTGRESQL "$POSTGRES" 5432 app backup database-secret 18 ""
verify_engine MYSQL "$MYSQL" 3306 app backup database-secret "$MYSQL_VERSION" ""
verify_engine MARIADB "$MARIADB" 3306 app backup database-secret "$MARIADB_VERSION" ""
verify_engine MONGODB "$MONGO" 27017 app backup database-secret "$MONGO_VERSION" admin
verify_engine CLICKHOUSE "$CLICKHOUSE" 8123 app backup database-secret 26.8 ""

printf 'Backup runner engine matrix passed.\n'
