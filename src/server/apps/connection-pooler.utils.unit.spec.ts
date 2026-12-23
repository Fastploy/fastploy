import { workloadsDesiredZodModel } from "@/shared/agent-protocol/v1/runtime";
import { withGeneration, workloadPlan } from "../runtime/workload-plan.utils";
import {
    POOLER_PORTS,
    pgbouncerFiles,
    pooledConnectionUrls,
    poolerBundle,
    poolerConfigHash,
    poolerRolePassword,
    poolerRoleSql,
    poolerSpec,
} from "./connection-pooler.utils";

const database = {
    hostname: "svc-db-1",
    port: 5432,
    username: "app",
    password: 'se"cret',
    databaseName: "shop db",
};

beforeEach(() => vi.stubEnv("FP_ENCRYPTION_KEY", "test-key"));
afterEach(() => vi.unstubAllEnvs());

describe("PgBouncer configuration", () => {
    it("runs a transaction and a session pooler against the App's server", () => {
        const files = pgbouncerFiles("db-1", database, { connectionPoolSize: 25 });
        for (const [mode, port] of [
            ["transaction", 6543],
            ["session", 5432],
        ] as const) {
            const config = files[`${mode}.ini`];
            expect(config).toContain("* = host=svc-db-1 port=5432");
            expect(config).toContain(`listen_port = ${port}`);
            expect(config).toContain(`pool_mode = ${mode}`);
            expect(config).toContain("default_pool_size = 25");
            expect(config).toContain("max_db_connections = 25");
        }
    });

    it("holds only its own password and looks every other one up in the database", () => {
        const files = pgbouncerFiles("db-1", database, { connectionPoolSize: 20 });
        expect(files["userlist.txt"]).toBe(`"pgbouncer" "${poolerRolePassword("db-1")}"\n`);
        expect(files["userlist.txt"]).not.toContain("se");
        expect(files["transaction.ini"]).toContain("auth_query = SELECT usename, passwd FROM pgbouncer.get_auth($1)");
        expect(files["transaction.ini"]).toContain("auth_dbname = shop db");
    });

    it("derives a stable, App-specific password for the pooler role", () => {
        expect(poolerRolePassword("db-1")).toMatch(/^[0-9a-f]{64}$/);
        expect(poolerRolePassword("db-1")).toBe(poolerRolePassword("db-1"));
        expect(poolerRolePassword("db-2")).not.toBe(poolerRolePassword("db-1"));
    });

    it("keeps the role unprivileged and the lookup function private to it", () => {
        const sql = poolerRoleSql("abc123");
        expect(sql).toContain("ALTER ROLE pgbouncer WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD 'abc123'");
        expect(sql).toContain("SECURITY DEFINER SET search_path = pg_catalog");
        expect(sql).toContain("REVOKE ALL ON FUNCTION pgbouncer.get_auth(text) FROM PUBLIC");
        expect(sql).toContain("(valuntil IS NULL OR valuntil > pg_catalog.now())");
    });

    it("builds pooled URLs on the pooler's Service", () => {
        expect(pooledConnectionUrls("db-1", database)).toEqual({
            transaction: "postgresql://app:se%22cret@svc-pgb-db-1:6543/shop%20db",
            session: "postgresql://app:se%22cret@svc-pgb-db-1:5432/shop%20db",
        });
    });
});

describe("the pooler on the runtime", () => {
    const files = (size: number) => pgbouncerFiles("db-1", database, { connectionPoolSize: size });

    it("starts a new pooler when its configuration changes, and only then", () => {
        expect(poolerConfigHash(poolerSpec(), files(20))).toBe(poolerConfigHash(poolerSpec(), files(20)));
        expect(poolerConfigHash(poolerSpec(), files(20))).not.toBe(poolerConfigHash(poolerSpec(), files(30)));
    });

    it("runs both pool modes as PgBouncer's own user, in service once both ports answer", () => {
        const spec = poolerSpec();
        expect(spec.image).toMatch(/^ghcr\.io\/cloudnative-pg\/pgbouncer:[\d.]+@sha256:[a-f0-9]{64}$/);
        expect(spec.user).toEqual({ uid: 998, gid: 996 });
        const [shell, flag, script] = spec.command ?? [];
        expect([shell, flag]).toEqual(["/bin/bash", "-c"]);
        expect(script).toContain("pgbouncer /etc/pgbouncer/transaction.ini &");
        expect(script).toContain("pgbouncer /etc/pgbouncer/session.ini &");
        expect(spec.stopSignal).toBe("SIGTERM");
        expect(script).toContain("kill -INT $transaction 2>/dev/null; kill -TERM $session");
        expect(spec.gracePeriodSeconds).toBe(300);
        for (const check of [spec.startup, spec.readiness]) {
            for (const port of Object.values(POOLER_PORTS)) expect(check?.command?.[2]).toContain(`/127.0.0.1/${port}`);
        }
        expect(spec.volumes).toEqual([]);
        expect(spec.imageMounts).toBeNull();
    });

    it("seals its configuration as files only PgBouncer reads, and a Server's document carries it as a POOLER", () => {
        const bundle = poolerBundle(files(20));
        expect(bundle.variables).toEqual([]);
        expect(bundle.registry).toBeNull();
        expect(bundle.files.map(({ path, mode }) => [path, mode])).toEqual([
            ["/etc/pgbouncer/transaction.ini", 0o400],
            ["/etc/pgbouncer/session.ini", 0o400],
            ["/etc/pgbouncer/userlist.txt", 0o400],
        ]);
        expect(Buffer.from(bundle.files[2]?.content ?? "", "base64").toString()).toBe(files(20)["userlist.txt"]);
        const document = withGeneration(
            workloadPlan([
                {
                    id: "r-pooler",
                    appId: "db-1",
                    environmentId: "env-1",
                    role: "POOLER",
                    desiredState: "RUN",
                    priority: "PRODUCTION",
                    spec: poolerSpec(),
                    sealed: "a".repeat(64),
                },
            ]),
            1,
        ).document();
        expect(workloadsDesiredZodModel.parse(document).replicas[0]?.role).toBe("POOLER");
    });
});
