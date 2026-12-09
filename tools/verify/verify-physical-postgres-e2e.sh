#!/usr/bin/env bash
set -euo pipefail

IMAGE="${FASTPLOY_BACKUP_E2E_IMAGE:-fastploy-backup-runner:physical-e2e}"
POSTGRES_MAJOR="${FASTPLOY_BACKUP_E2E_POSTGRES_MAJOR:-18}"
case "$POSTGRES_MAJOR" in
    17) POSTGRES_IMAGE="postgres:17.12-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73" ;;
    18) POSTGRES_IMAGE="postgres:18.7-alpine@sha256:0115267ab5a509022df9319c77be365cef335adb71556c75f60f5360ee247e71" ;;
    *) echo "Physical backup verification requires PostgreSQL 17 or 18." >&2; exit 1 ;;
esac
SUFFIX="$$"
NETWORK="fp-physical-${SUFFIX}"
OBJECT_STORAGE="fp-physical-storage-${SUFFIX}"
SOURCE="fp-physical-source-${SUFFIX}"
WAL_RUNNER="fp-physical-wal-${SUFFIX}"
RESTORE="fp-physical-restore-${SUFFIX}"
WORK="$(mktemp -d)"
POLICY="11111111-1111-4111-8111-111111111111"
FULL_ARTIFACT="22222222-2222-4222-8222-222222222222"
INCREMENTAL_ARTIFACT="33333333-3333-4333-8333-333333333333"
PREFIX="organizations/e2e-organization/backup-policies/${POLICY}/runs"

cleanup() {
    docker rm -f "$WAL_RUNNER" "$RESTORE" "$SOURCE" "$OBJECT_STORAGE" >/dev/null 2>&1 || true
    docker network rm "$NETWORK" >/dev/null 2>&1 || true
    rm -rf "$WORK"
}
trap cleanup EXIT

wait_for() {
    local label="$1"
    shift
    for _ in $(seq 1 120); do
        if "$@" >/dev/null 2>&1; then return 0; fi
        sleep 1
    done
    echo "${label} did not become ready" >&2
    return 1
}

base_spec() {
    local action="$1" run_id="$2" artifact_id="$3" object_key="$4"
    jq -n \
        --arg action "$action" --arg runId "$run_id" --arg artifactId "$artifact_id" --arg objectKey "$object_key" \
        --arg policyId "$POLICY" --arg pgVersion "$POSTGRES_MAJOR" \
        '{
            version: 1, action: $action, engine: "POSTGRESQL",
            organizationId: "e2e-organization", computeId: "e2e-compute", environmentId: "e2e-environment",
            policyId: $policyId, runId: $runId, artifactId: $artifactId, objectKey: $objectKey,
            recoveryKey: "physical-e2e-recovery-key",
            database: { host: "source", port: 5432, name: "app", username: "backup", password: "database-secret", version: $pgVersion, sslMode: "disable" },
            storage: { endpoint: "http://storage:9090", region: "us-east-1", bucket: "fastploy-backups", accessKey: "fastploy-test", secretKey: "fastploy-test-secret", usePathStyle: true, skipTlsVerify: false }
        }'
}

run_spec() {
    local spec="$1"
    docker run --rm --network "$NETWORK" --mount "type=bind,source=${spec},target=/run/fastploy/spec.json,readonly" "$IMAGE"
}

restore_spec() {
    local file="$1" run_id="$2" include_wal="$3" target_time="${4:-}"
    base_spec PHYSICAL_RESTORE "$run_id" "$INCREMENTAL_ARTIFACT" "${PREFIX}/incremental/artifact.data" | jq \
        --arg fullCompleted "$FULL_COMPLETED" --arg incrementalCompleted "$INCREMENTAL_COMPLETED" \
        --arg target "$target_time" --arg prefix "${PREFIX}/wal" --argjson includeWal "$include_wal" \
        --arg fullWalEnd "$FULL_WAL_END" --arg incrementalWalEnd "$INCREMENTAL_WAL_END" \
        '.physicalRestore = {
            artifacts: [
                { type: "FULL", artifactId: "22222222-2222-4222-8222-222222222222", objectKey: "'"${PREFIX}"'/full/artifact.data", manifestObjectKey: "'"${PREFIX}"'/full/artifact.data.pg-manifest", codec: "ZSTD", timelineId: "1", walEnd: $fullWalEnd, completedAt: $fullCompleted },
                { type: "INCREMENTAL", artifactId: "33333333-3333-4333-8333-333333333333", objectKey: "'"${PREFIX}"'/incremental/artifact.data", manifestObjectKey: "'"${PREFIX}"'/incremental/artifact.data.pg-manifest", codec: "ZSTD", timelineId: "1", walEnd: $incrementalWalEnd, completedAt: $incrementalCompleted }
            ],
            includeWal: $includeWal
        }
        | .physicalRestore.artifacts[0].walEnd = $fullWalEnd
        | .physicalRestore.artifacts[1].walEnd = $incrementalWalEnd
        | if $includeWal then .physicalRestore.walObjectPrefix = $prefix else . end
        | if $target != "" then .physicalRestore.recoveryTargetTime = $target else . end' >"$file"
}

run_restore() {
    local spec="$1" output="$2" scratch="$3"
    mkdir -p "$output" "$scratch"
    chmod 0777 "$output" "$scratch"
    docker run --rm --user 70:70 --network "$NETWORK" \
        --mount "type=bind,source=${spec},target=/run/fastploy/spec.json,readonly" \
        --mount "type=bind,source=${output},target=/restore/output" \
        --mount "type=bind,source=${scratch},target=/restore/scratch" \
        "$IMAGE"
}

boot_and_query() {
    local output="$1" expected="$2"
    docker rm -f "$RESTORE" >/dev/null 2>&1 || true
    docker run -d --name "$RESTORE" --network "$NETWORK" --user 70:70 \
        -e PGDATA=/var/lib/fp-postgres/data \
        --mount "type=bind,source=${output}/data,target=/var/lib/fp-postgres/data" \
        "$POSTGRES_IMAGE" >/dev/null
    wait_for "restored PostgreSQL" docker exec "$RESTORE" pg_isready -h 127.0.0.1 -U backup -d app
    wait_for "restored PostgreSQL promotion" docker exec "$RESTORE" psql -U backup -d app -v ON_ERROR_STOP=1 \
        -c "DO \$\$ BEGIN IF pg_is_in_recovery() THEN RAISE EXCEPTION 'recovery still running'; END IF; END \$\$;"
    local rows
    rows="$(docker exec "$RESTORE" psql -U backup -d app -Atc 'SELECT phase FROM restore_marker ORDER BY phase')"
    [[ "$rows" == "$expected" ]]
    docker exec "$RESTORE" psql -U backup -d app -v ON_ERROR_STOP=1 \
        -c "INSERT INTO restore_marker VALUES ('after-promotion');" >/dev/null
    docker rm -f "$RESTORE" >/dev/null
}

docker network create "$NETWORK" >/dev/null
# S3Mock (Apache-2.0) stands in for the customer's object storage and needs no credentials.
docker run -d --name "$OBJECT_STORAGE" --network "$NETWORK" --network-alias storage \
    adobe/s3mock:latest@sha256:ab01a6946750f451ca215a47e91030695b260e4003b8a5a6201d25029b8fca92 >/dev/null
wait_for "object storage" docker run --rm --network "$NETWORK" curlimages/curl:8.19.0 -fsS http://storage:9090/
docker run --rm --network "$NETWORK" curlimages/curl:8.19.0 -fsS -X PUT http://storage:9090/fastploy-backups >/dev/null

docker run -d --name "$SOURCE" --network "$NETWORK" --network-alias source \
    -e POSTGRES_DB=app -e POSTGRES_USER=backup -e POSTGRES_PASSWORD=database-secret -e POSTGRES_HOST_AUTH_METHOD=trust \
    "$POSTGRES_IMAGE" \
    -c wal_level=replica -c summarize_wal=on -c max_wal_senders=10 -c max_replication_slots=10 \
    -c archive_mode=on -c archive_command=/bin/true -c archive_timeout=5s >/dev/null
wait_for "source PostgreSQL" docker exec "$SOURCE" pg_isready -h 127.0.0.1 -U backup -d app
docker exec "$SOURCE" sh -ec 'printf "host replication all all trust\n" >> "$PGDATA/pg_hba.conf"'
docker exec "$SOURCE" psql -U backup -d app -c "SELECT pg_reload_conf();" >/dev/null
docker exec "$SOURCE" psql -U backup -d app -v ON_ERROR_STOP=1 -c \
    "CREATE TABLE restore_marker (phase text PRIMARY KEY); INSERT INTO restore_marker VALUES ('before-full');" >/dev/null

mkdir -p "$WORK/wal" && chmod 0777 "$WORK/wal"
base_spec WAL_STREAM wal-stream "$POLICY" "${PREFIX}/wal" | jq --arg prefix "${PREFIX}/wal" \
    '.wal = { slotName: "fp_wal_11111111111141118111111111111111", objectPrefix: $prefix }' >"$WORK/wal.json"
docker run -d --name "$WAL_RUNNER" --network "$NETWORK" \
    --mount "type=bind,source=${WORK}/wal.json,target=/run/fastploy/spec.json,readonly" \
    --mount "type=bind,source=${WORK}/wal,target=/wal/queue" "$IMAGE" >/dev/null

base_spec PHYSICAL_BACKUP full "$FULL_ARTIFACT" "${PREFIX}/full/artifact.data" | jq \
    '.physical = { type: "FULL", slotName: "fp_base_full_e2e", manifestObjectKey: "'"${PREFIX}"'/full/artifact.data.pg-manifest" }' >"$WORK/full.json"
FULL_RESULT="$(run_spec "$WORK/full.json")"
FULL_COMPLETED="$(jq -r .completedAt <<<"$FULL_RESULT")"
FULL_WAL_END="$(jq -r .walEnd <<<"$FULL_RESULT")"
docker exec "$SOURCE" psql -U backup -d app -c "INSERT INTO restore_marker VALUES ('after-full');" >/dev/null

base_spec PHYSICAL_BACKUP incremental "$INCREMENTAL_ARTIFACT" "${PREFIX}/incremental/artifact.data" | jq \
    '.physical = { type: "INCREMENTAL", slotName: "fp_base_incremental_e2e", manifestObjectKey: "'"${PREFIX}"'/incremental/artifact.data.pg-manifest", parentArtifactId: "22222222-2222-4222-8222-222222222222", parentManifestObjectKey: "'"${PREFIX}"'/full/artifact.data.pg-manifest" }' >"$WORK/incremental.json"
INCREMENTAL_RESULT="$(run_spec "$WORK/incremental.json")"
INCREMENTAL_COMPLETED="$(jq -r .completedAt <<<"$INCREMENTAL_RESULT")"
INCREMENTAL_WAL_END="$(jq -r .walEnd <<<"$INCREMENTAL_RESULT")"

restore_spec "$WORK/exact.json" exact false
run_restore "$WORK/exact.json" "$WORK/exact-output" "$WORK/exact-scratch" >/dev/null
boot_and_query "$WORK/exact-output" $'after-full\nbefore-full'

docker exec "$SOURCE" psql -U backup -d app -c "INSERT INTO restore_marker VALUES ('before-target'); SELECT pg_switch_wal();" >/dev/null
sleep 2
TARGET_TIME="$(date -u +'%Y-%m-%dT%H:%M:%SZ')"
sleep 2
docker exec "$SOURCE" psql -U backup -d app -c "INSERT INTO restore_marker VALUES ('after-target'); SELECT pg_switch_wal();" >/dev/null
sleep 8
docker stop "$WAL_RUNNER" >/dev/null

restore_spec "$WORK/pitr.json" pitr true "$TARGET_TIME"
run_restore "$WORK/pitr.json" "$WORK/pitr-output" "$WORK/pitr-scratch" >/dev/null
boot_and_query "$WORK/pitr-output" $'after-full\nbefore-full\nbefore-target'

echo "PostgreSQL ${POSTGRES_MAJOR} physical Full, incremental, exact restore, WAL, and PITR passed."
