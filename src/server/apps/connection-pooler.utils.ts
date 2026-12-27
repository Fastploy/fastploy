import { createHash, createHmac } from "node:crypto";
import type { SealedBundle } from "@/shared/agent-protocol/v1/artifacts";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { DatabaseTemplateInfoModel } from "@/shared/model/database-template-info.model";
import { MAX_STOP_GRACE_SECONDS } from "@/shared/model/stop-signal.model";
import { ResourceNameUtils } from "@/shared/utils/resource-name.utils";
import type { RuntimeSpec } from "../runtime/runtime-spec.utils";
import { CryptoUtils } from "../utils/crypto.utils";

/** Ports as Supabase and most tooling expect them: transaction pooling on 6543, session pooling on 5432. */
export const POOLER_PORTS = { transaction: 6543, session: 5432 } as const;
type PoolMode = keyof typeof POOLER_PORTS;

export const PGBOUNCER_IMAGE =
    "ghcr.io/cloudnative-pg/pgbouncer:1.26.2@sha256:8de393efefa500815547af9008474a8af5ae7b1d50ef2197a027443c345d7b28";
const MiB = 1024 * 1024;
/** The pgbouncer user and group baked into the image. */
const PGBOUNCER_UID = 998;
const PGBOUNCER_GID = 996;
const CONFIG_DIR = "/etc/pgbouncer";
const POOLER_ROLE = "pgbouncer";

type Database = Pick<DatabaseTemplateInfoModel, "hostname" | "port" | "username" | "password" | "databaseName">;

/** Never stored: derived from the platform's encryption key. */
export function poolerRolePassword(appId: string) {
    return createHmac("sha256", CryptoUtils.getKey()).update(`pgbouncer:${appId}`).digest("hex");
}

/**
 * Through one function instead of a copy of every password, so all roles can use the pooler and password changes need
 * no update.
 */
export function poolerRoleSql(password: string) {
    return `DO $$ BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${POOLER_ROLE}') THEN CREATE ROLE ${POOLER_ROLE}; END IF;
END $$;
ALTER ROLE ${POOLER_ROLE} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '${password}';
CREATE SCHEMA IF NOT EXISTS ${POOLER_ROLE};
CREATE OR REPLACE FUNCTION ${POOLER_ROLE}.get_auth(p_usename text) RETURNS TABLE(usename name, passwd text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
    SELECT usename, passwd FROM pg_catalog.pg_shadow
    WHERE usename = p_usename AND (valuntil IS NULL OR valuntil > pg_catalog.now())
$$;
REVOKE ALL ON FUNCTION ${POOLER_ROLE}.get_auth(text) FROM PUBLIC;
GRANT USAGE ON SCHEMA ${POOLER_ROLE} TO ${POOLER_ROLE};
GRANT EXECUTE ON FUNCTION ${POOLER_ROLE}.get_auth(text) TO ${POOLER_ROLE};`;
}

function pgbouncerConfig(database: Database, mode: PoolMode, poolSize: number) {
    return [
        "[databases]",
        `* = host=${database.hostname} port=${database.port}`,
        "",
        "[pgbouncer]",
        "listen_addr = 0.0.0.0",
        `listen_port = ${POOLER_PORTS[mode]}`,
        "unix_socket_dir =",
        "auth_type = scram-sha-256",
        `auth_file = ${CONFIG_DIR}/userlist.txt`,
        `auth_user = ${POOLER_ROLE}`,
        `auth_query = SELECT usename, passwd FROM ${POOLER_ROLE}.get_auth($1)`,
        `auth_dbname = ${database.databaseName}`,
        `pool_mode = ${mode}`,
        `default_pool_size = ${poolSize}`,
        `max_db_connections = ${poolSize}`,
        "max_client_conn = 1000",
        // Protocol-level prepared statements from drivers keep working in transaction mode.
        "max_prepared_statements = 200",
        // JDBC sends it on every connection; PostgreSQL would refuse the pooled session without this.
        "ignore_startup_parameters = extra_float_digits",
        // A database that just started is tried again after a second, not after 15.
        "server_login_retry = 1",
        "",
    ].join("\n");
}

export function pgbouncerFiles(
    appId: string,
    database: Database,
    settings: Pick<AppExtendedModel, "connectionPoolSize">,
): Record<string, string> {
    return {
        "transaction.ini": pgbouncerConfig(database, "transaction", settings.connectionPoolSize),
        "session.ini": pgbouncerConfig(database, "session", settings.connectionPoolSize),
        "userlist.txt": `"${POOLER_ROLE}" "${poolerRolePassword(appId)}"\n`,
    };
}

export function poolerHostname(appId: string) {
    return ResourceNameUtils.toPrivateDomain(ResourceNameUtils.toConnectionPoolerId(appId));
}

export function pooledConnectionUrls(appId: string, database: Database) {
    const auth = `${encodeURIComponent(database.username)}:${encodeURIComponent(database.password)}`;
    const url = (mode: PoolMode) =>
        `postgresql://${auth}@${poolerHostname(appId)}:${POOLER_PORTS[mode]}/${encodeURIComponent(database.databaseName)}`;
    return { transaction: url("transaction"), session: url("session") };
}

export const POOLER_CLAIM = { cpuMillis: 20, memoryBytes: 32 * MiB };

/**
 * On SIGUSR1, the transaction pool lets no new query through until the database answers again: it finishes the running
 * transactions, waits for the database to go away, then for it to come back. Its clients wait too, for less than the
 * 120 seconds after which PgBouncer refuses them. A session keeps its server, so the session pool cannot hold.
 */
const HOLD = [
    'answers() { timeout 1 /bin/bash -c "exec 3<>/dev/tcp/$database" 2>/dev/null; }',
    "hold() {",
    "  kill -USR1 $transaction",
    "  end=$((SECONDS + 110)); gone=$((SECONDS + 20))",
    "  while [ $SECONDS -lt $gone ] && answers; do sleep 0.2; done",
    "  while [ $SECONDS -lt $end ] && ! answers; do sleep 0.2; done",
    "  kill -USR2 $transaction",
    "}",
];
/** What makes a running pooler hold its queries, run in its container. */
export const HOLD_COMMAND = ["/bin/bash", "-c", "kill -USR1 1"];

/**
 * Either process ending ends the container, which the Agent starts again. On the stop signal, the transaction pool
 * waits for its transactions (SIGINT) and the session pool for its clients to disconnect (SIGTERM), as a session holds
 * its server for as long as it lasts, until the grace period ends.
 */
const POOLER_SCRIPT = [
    `database=$(sed -n 's|^\\* = host=\\(.*\\) port=\\(.*\\)$|\\1/\\2|p' ${CONFIG_DIR}/transaction.ini)`,
    ...HOLD,
    "trap 'stopping=1; kill -INT $transaction 2>/dev/null; kill -TERM $session 2>/dev/null' TERM INT",
    `pgbouncer ${CONFIG_DIR}/transaction.ini & transaction=$!`,
    `pgbouncer ${CONFIG_DIR}/session.ini & session=$!`,
    "trap 'holding=1; hold &' USR1",
    // A trapped signal ends the wait too, and only that of a hold goes on waiting.
    'while :; do holding=; wait -n $transaction $session; code=$?; [ -n "$holding" ] || break; done',
    '[ -n "$stopping" ] || kill -INT $transaction $session 2>/dev/null',
    "while kill -0 $transaction 2>/dev/null || kill -0 $session 2>/dev/null; do wait $transaction $session; done",
    '[ -n "$stopping" ] && exit 0',
    "exit $(( code == 0 ? 1 : code ))",
].join("\n");

const BOTH_PORTS = Object.values(POOLER_PORTS)
    .map((port) => `exec {fd}<>/dev/tcp/127.0.0.1/${port}`)
    .join(" && ");
const poolerCheck = (failureThreshold: number) => ({
    http: null,
    tcp: null,
    command: ["/bin/bash", "-c", BOTH_PORTS],
    initialDelaySeconds: 0,
    periodSeconds: 5,
    timeoutSeconds: 2,
    failureThreshold,
    successThreshold: 1,
});

export function poolerSpec(): RuntimeSpec {
    return {
        image: PGBOUNCER_IMAGE,
        command: ["/bin/bash", "-c", POOLER_SCRIPT],
        args: null,
        workingDir: null,
        user: { uid: PGBOUNCER_UID, gid: PGBOUNCER_GID },
        resources: {
            cpuLimitMillis: null,
            cpuReservationMillis: POOLER_CLAIM.cpuMillis,
            memoryLimitBytes: 256 * MiB,
            pidsLimit: 64,
        },
        stopSignal: "SIGTERM",
        /** As long as an App may wait: how long a session held through a replaced pooler lasts. */
        gracePeriodSeconds: MAX_STOP_GRACE_SECONDS,
        startup: poolerCheck(24),
        readiness: poolerCheck(3),
        volumes: [],
        preStop: null,
        imageMounts: null,
    };
}

export function poolerBundle(files: Record<string, string>): SealedBundle {
    return {
        variables: [],
        files: Object.entries(files).map(([name, content]) => ({
            path: `${CONFIG_DIR}/${name}`,
            mode: 0o400,
            content: Buffer.from(content).toString("base64"),
        })),
        registry: null,
    };
}

/** A pooler running another one is replaced. */
export function poolerConfigHash(spec: RuntimeSpec, files: Record<string, string>) {
    return createHash("sha256").update(JSON.stringify({ spec, files })).digest("hex");
}
