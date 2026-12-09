import { createHash } from "node:crypto";
import { createTestApp } from "@/__tests__/app-test.utils";
import { getPostgresAppTemplate } from "@/shared/templates/databases/postgres.template";
import { appRuntimeSpec } from "../runtime/runtime-spec.utils";
import {
    managedPostgresOf,
    managedPostgresSpec,
    postgresUpgradeContainer,
    postgresUpgradeImages,
} from "./managed-postgres.utils";

const IMAGE = `ghcr.io/fastploy/postgres:18.7@sha256:${"a".repeat(64)}`;
const OLD_TEMPLATE_ARGS = JSON.stringify([
    "-c",
    "hba_file=/etc/fastploy/pg_hba.conf",
    "-c",
    "shared_preload_libraries=pg_stat_statements,pg_cron,pgaudit",
    "-c",
    "cron.database_name=$(POSTGRES_DB)",
    "-c",
    "cron.host=/var/run/postgresql",
]);

function postgresSpec(containerArgs = getPostgresAppTemplate().appModel.containerArgs) {
    return appRuntimeSpec(createTestApp({ appType: "POSTGRES", containerArgs, appPorts: [] }), IMAGE);
}

describe("a PostgreSQL App on its major", () => {
    it("is one of Fastploy's majors, with the extensions its extensions require", () => {
        expect(
            managedPostgresOf({ appType: "POSTGRES", postgresMajor: 19, postgresExtensions: ["pgrouting"] }),
        ).toEqual({
            major: 19,
            extensions: ["postgis", "pgrouting"],
        });
        expect(managedPostgresOf({ appType: "POSTGRES", postgresMajor: null })).toBeUndefined();
        expect(managedPostgresOf({ appType: "MYSQL", postgresMajor: 18 })).toBeUndefined();
    });

    it("mounts its extensions, checkpoints before it stops, and preloads only what its extensions need", () => {
        const spec = managedPostgresSpec(postgresSpec(OLD_TEMPLATE_ARGS), { major: 18, extensions: ["vector"] });
        expect(spec.imageMounts).toEqual({
            root: "/opt/fastploy/extensions",
            images: [
                { name: "vector", image: `registry.fastploy.internal/fastploy/postgres@sha256:${"0".repeat(64)}` },
            ],
        });
        expect(spec.image).toBe(`registry.fastploy.internal/fastploy/postgres:18.7@sha256:${"a".repeat(64)}`);
        expect(spec.preStop?.join(" ")).toContain("CHECKPOINT");
        expect(spec.args).toContain("hba_file=/etc/fastploy/pg_hba.conf");
        expect(spec.args?.filter((arg) => arg.startsWith("shared_preload_libraries="))).toEqual([
            "shared_preload_libraries=pg_stat_statements",
        ]);
        expect(spec.args?.some((arg) => arg.startsWith("cron."))).toBe(false);
    });

    it("changes only the image mounts when an extension without a preload joins a running spec", () => {
        const running = managedPostgresSpec(postgresSpec(), { major: 18, extensions: [] });
        const withVector = managedPostgresSpec(running, { major: 18, extensions: ["vector", "postgis"] });
        expect({ ...withVector, imageMounts: running.imageMounts }).toEqual(running);
        const withCron = managedPostgresSpec(withVector, { major: 18, extensions: ["vector", "postgis", "pg_cron"] });
        expect(withCron.args).toContain("shared_preload_libraries=pg_stat_statements,pg_cron");
        expect(withCron.args).toContain("cron.database_name=$(POSTGRES_DB)");
    });
});

describe("the upgrade of a PostgreSQL database to the next major", () => {
    const digest = (key: string) => `sha256:${createHash("sha256").update(key).digest("hex")}`;
    const image = (key: string) => `ghcr.io/fastploy/postgres@${digest(key)}`;
    const copy = (key: string) => `registry.fastploy.internal/fastploy/postgres@${digest(key)}`;
    const base = (major: number, version: string) =>
        `registry.fastploy.internal/fastploy/postgres:${version}@${digest(String(major))}`;
    beforeEach(() => {
        const keys = ["18", "19", "18/vector", "19/vector", "18/postgis", "19/postgis"];
        vi.stubEnv("FP_POSTGRES_IMAGES", keys.map((key) => `${key}=${image(key)}`).join(","));
    });
    afterEach(() => vi.unstubAllEnvs());
    const input = {
        from: { major: 18 as const, extensions: ["vector", "postgis"] },
        to: 19 as const,
        volume: { handle: "clone-1", path: "/var/lib/fp-postgres" },
        user: { uid: 70, gid: 70 },
        variables: { PGDATA: "/var/lib/fp-postgres/data", POSTGRES_USER: "fastploy", POSTGRES_DB: "app" },
    };

    it("runs the new major's script on the clone, with the old major's binaries and both majors' extensions", () => {
        const { spec, bundle } = postgresUpgradeContainer(input);
        expect(spec).toMatchObject({
            image: base(19, "19.0"),
            command: ["fastploy-upgrade-postgres"],
            user: { uid: 70, gid: 70 },
            volumes: [{ volume: "clone-1", path: "/var/lib/fp-postgres", readOnly: false, snapshot: null }],
            imageMounts: {
                root: "/opt/fastploy/extensions",
                images: [
                    { name: "postgres-18", image: base(18, "18.7") },
                    { name: "18-vector", image: copy("18/vector") },
                    { name: "18-postgis", image: copy("18/postgis") },
                    { name: "vector", image: copy("19/vector") },
                    { name: "postgis", image: copy("19/postgis") },
                ],
            },
        });
        const args = spec.args ?? [];
        const separator = args.indexOf("--");
        const [old, upgraded] = [args.slice(0, separator), args.slice(separator + 1)];
        expect(old.slice(0, 2)).toEqual(["--from", "/opt/fastploy/extensions/postgres-18"]);
        expect(old.join(" ")).toContain("/opt/fastploy/extensions/18-postgis");
        expect(old.join(" ")).not.toMatch(/extensions\/postgis/);
        expect(upgraded.join(" ")).toContain("/opt/fastploy/extensions/postgis");
        expect(upgraded.join(" ")).not.toContain("18-");
        expect(bundle.variables).toEqual([
            { name: "PGDATA", value: "/var/lib/fp-postgres/data" },
            { name: "POSTGRES_USER", value: "fastploy" },
            { name: "POSTGRES_DB", value: "app" },
        ]);
    });

    it("copies both bases and each extension of both majors into the Compute's registry first", () => {
        expect(postgresUpgradeImages(input)).toEqual([
            `ghcr.io/fastploy/postgres:18.7@${digest("18")}`,
            `ghcr.io/fastploy/postgres:19.0@${digest("19")}`,
            image("18/vector"),
            image("18/postgis"),
            image("19/vector"),
            image("19/postgis"),
        ]);
    });
});
