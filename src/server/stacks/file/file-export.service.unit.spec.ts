import { DEFAULT_TRAFFIC_SETTINGS } from "@/shared/model/traffic-protection.model";

const mocks = vi.hoisted(() => ({ environment: vi.fn(), current: vi.fn(), extensions: vi.fn() }));
vi.mock("../../adapters/db.client", () => ({ default: { client: { environment: { findFirst: mocks.environment } } } }));
vi.mock("../../apps/postgres-extension.service", () => ({ default: { list: mocks.extensions } }));
vi.mock("./file-state.service", () => ({ default: { current: mocks.current } }));

import { parse, stringify } from "yaml";
import { parseFastployFile } from "@/shared/utils/fastploy-file.utils";
import { desiredServices, type ManagedSettings } from "./file-desired-state.utils";
import fileExportService from "./file-export.service";
import { type CurrentService, planService } from "./file-plan.utils";

const ref = (inner: string) => ["$", "{{", inner, "}}"].join("");
const settings = (patch: Partial<ManagedSettings>) =>
    ({
        ...DEFAULT_TRAFFIC_SETTINGS,
        sourceType: "GITHUB",
        buildMethod: "AUTOMATIC",
        dockerfilePath: "./Dockerfile",
        replicas: 1,
        autoscalingEnabled: false,
        healthCheckPeriodSeconds: 15,
        healthCheckTimeoutSeconds: 5,
        healthCheckFailureThreshold: 3,
        healthCheckStartPeriodSeconds: 0,
        vaultSelection: "ALL",
        vaultKeys: [],
        buildVariableNames: [],
        ...patch,
    }) as Required<ManagedSettings>;
const app = (name: string, patch: Partial<CurrentService> = {}): CurrentService => ({
    appId: `app-${name}`,
    name,
    appType: "APP",
    settings: settings({}),
    ports: [],
    exposures: [],
    domains: [],
    generatedDomains: [],
    basicAuths: [],
    volumes: [],
    cronJobs: [],
    extensions: [],
    publicAccess: false,
    variables: {},
    fileImage: null,
    registry: null,
    imageDigest: null,
    ...patch,
});

const linked = {
    githubAppInstallationId: "installation",
    githubRepositoryId: "42",
    githubRepositoryOwner: "acme",
    githubRepositoryName: "shop",
    gitBranch: "main",
    gitUrl: "https://github.com/acme/shop.git",
    containerImageSource: null,
    containerRegistryConnectionId: null,
    containerRegistryUsername: null,
    rootDirectory: null,
    dockerBuildContext: null,
    dockerBuildTarget: null,
};

function roundTrip(file: unknown, apps: CurrentService[]) {
    const parsed = parseFastployFile(stringify(file));
    expect(parsed.issues).toEqual([]);
    const desired = desiredServices(parsed.file?.services ?? {}, {
        github: { ...linked, githubAppInstallationId: "installation" },
        vaultLinked: false,
        registries: [],
    });
    return Object.fromEntries(
        apps.map((current) => {
            const service = desired.find(({ name }) => name === current.name);
            return [current.name, service && planService(service, current, "stack-1").changes];
        }),
    );
}

async function exported(...apps: CurrentService[]) {
    mocks.environment.mockResolvedValue({ id: "env", apps: apps.map(({ name }) => ({ name })) });
    mocks.current.mockResolvedValue(new Map(apps.map((item) => [item.name, item])));
    const result = await fileExportService.export("org", "env");
    return { ...result, file: parse(result.yaml) };
}

describe("fileExportService", () => {
    it("writes each App with the keys it uses, and leaves out defaults", async () => {
        const { file, gaps, yaml } = await exported(
            app("web", {
                settings: settings({
                    buildMethod: "DOCKERFILE",
                    dockerfilePath: "web/Dockerfile",
                    rootDirectory: "web",
                    dockerBuildContext: ".",
                    dockerBuildTarget: "prod",
                    entrypoint: "yarn start",
                    startCommand: "--port 3000",
                    autoscalingEnabled: true,
                    autoscalingMinReplicas: 2,
                    autoscalingMaxReplicas: 4,
                    autoscalingCpuUtilization: 60,
                    cpuReservation: 250,
                    memoryReservation: 512,
                    memoryLimit: 2_048,
                    healthChechHttpGetPath: "/health",
                    healthCheckHttpPort: 3000,
                    healthCheckStartPeriodSeconds: 10,
                    preDeployCommand: "migrate",
                    vaultSelection: "SELECTED",
                    vaultKeys: ["STRIPE_KEY"],
                }),
                ports: [{ port: 3000, protocol: "TCP" }],
                domains: [
                    { hostname: "shop.test", pathPrefix: "/", port: 3000 },
                    { hostname: "shop.test", pathPrefix: "/api", port: 3000 },
                ],
                volumes: [
                    { id: "v", containerMountPath: "/uploads", size: 1_536, maxSize: 102_400, sharedAccess: true },
                ],
                cronJobs: [
                    { name: "nightly", schedule: "0 6 * * *", command: "report", timeoutMinutes: 30, enabled: false },
                ],
                variables: {
                    DATABASE_URL: ref("db.DATABASE_URL"),
                    TOKEN: "hunter2",
                    GREETING: "hello from the dashboard",
                    STRIPE_KEY: "set in the dashboard too",
                    CACHE: "redis://default:pa55@cache:6379",
                },
            }),
        );
        expect(gaps).toEqual([]);
        expect(yaml).not.toContain("hunter2");
        expect(yaml).not.toContain("pa55");
        expect(yaml.split("\n")[0]).toBe("# yaml-language-server: $schema=https://app.fastploy.com/schema/v1.json");
        expect(file.services.web).toEqual({
            build: { method: "dockerfile", dockerfile: "web/Dockerfile", context: ".", target: "prod" },
            command: "yarn start",
            args: ["--port", "3000"],
            port: 3000,
            domains: ["shop.test", "shop.test/api"],
            autoscale: { min: 2, max: 4, cpu: 60 },
            resources: { cpu: 0.25, memory: "512MB", memoryLimit: "2GB" },
            healthcheck: { path: "/health", port: 3000, interval: 15, timeout: 5, retries: 3, startPeriod: 10 },
            predeploy: "migrate",
            env: { DATABASE_URL: ref("db.DATABASE_URL"), GREETING: "hello from the dashboard" },
            secrets: ["CACHE", "STRIPE_KEY", "TOKEN"],
            volumes: [{ path: "/uploads", size: "1536MB", shared: true }],
            cronJobs: { nightly: { schedule: "0 6 * * *", command: "report", timeout: 30, enabled: false } },
        });
    });

    it.each([
        [null, null, {}],
        ["yarn start", null, { command: "yarn start" }],
        [null, "--port 3000", { args: ["--port", "3000"] }],
        [null, "", { args: [] }],
        ['sh -c "run && wait"', '--name "a b" ""', { command: 'sh -c "run && wait"', args: ["--name", "a b", ""] }],
        ["/entry", "", { command: "/entry", args: [] }],
    ])(
        "writes entrypoint %j and start command %j as command and args that apply back unchanged",
        async (entrypoint, startCommand, keys) => {
            const current = app("web", {
                settings: settings({
                    sourceType: "CONTAINER",
                    containerImageSource: "nginx:1",
                    entrypoint,
                    startCommand,
                }),
            });
            const { file } = await exported(current);
            expect(file.services.web).toEqual({ image: "nginx:1", ...keys });
            expect(roundTrip(file, [current])).toEqual({ web: [] });
        },
    );

    it("writes images, commands, several ports, fixed replicas and other health checks", async () => {
        const { file } = await exported(
            app("worker", {
                settings: settings({
                    sourceType: "CONTAINER",
                    containerImageSource: "ghcr.io/acme/worker:1",
                    entrypoint: 'sh -c "run && wait"',
                    replicas: 3,
                    healthCheckTcpPort: 9000,
                }),
                ports: [
                    { port: 9000, protocol: "TCP" },
                    { port: 53, protocol: "UDP" },
                ],
                registry: "GHCR acme",
            }),
            app("cron", {
                settings: settings({
                    healthCheckCommand: '["check"]',
                    preDeployCommand: "migrate",
                    preDeployBackup: true,
                }),
            }),
            app("plain"),
            app("web", {
                settings: settings({ sourceType: "CONTAINER", containerImageSource: "ghcr.io/acme/web:abc123" }),
                fileImage: "ghcr.io/acme/web",
            }),
        );
        expect(file.services.worker).toEqual({
            image: "ghcr.io/acme/worker:1",
            registry: "GHCR acme",
            command: 'sh -c "run && wait"',
            ports: [9000, { port: 53, protocol: "udp" }],
            public: false,
            replicas: 3,
            healthcheck: { tcp: 9000, interval: 15, timeout: 5, retries: 3 },
        });
        expect(file.services.cron.healthcheck).toMatchObject({ command: ["check"] });
        expect(file.services.cron.predeploy).toEqual({ command: "migrate", backup: true });
        expect(file.services.plain).toEqual({});
        // So the next CI deploy still chooses it.
        expect(file.services.web).toEqual({ image: "ghcr.io/acme/web" });
    });

    it("writes databases as their engine, size, resources, backups, pooler and extensions", async () => {
        mocks.extensions.mockResolvedValue([
            { name: "postgis", defaultVersion: "3.6", comment: "" },
            { name: "vector", defaultVersion: "0.8", installedVersion: "0.8", comment: "" },
        ]);
        const { file } = await exported(
            app("db", {
                appType: "POSTGRES",
                settings: settings({ cpuLimit: 1_000, connectionPooling: true, connectionPoolSize: 20 }),
                volumes: [
                    {
                        id: "v",
                        containerMountPath: "/var/lib/fp-postgres",
                        size: 20_480,
                        maxSize: 102_400,
                        sharedAccess: false,
                    },
                ],
                variables: { POSTGRES_PASSWORD: "generated" },
                backup: { schedule: "0 3 * * *", retentionDays: 14, storage: "r2", continuous: true, enabled: true },
            }),
            app("cache", {
                appType: "REDIS",
                publicAccess: true,
                backup: { schedule: "0 4 * * *", retentionCount: 3, enabled: true },
            }),
            app("empty", { appType: "MONGODB", backup: { schedule: "0 5 * * *", enabled: true } }),
            app("off", { appType: "MYSQL", backup: { schedule: "0 5 * * *", enabled: false } }),
        );
        expect(file.services.db).toEqual({
            database: "postgres",
            volume: "20GB",
            pooler: true,
            resources: { cpuLimit: 1 },
            backup: { schedule: "0 3 * * *", keep: { days: 14 }, storage: "r2", continuous: true },
            extensions: ["vector"],
        });
        expect(file.services.cache).toEqual({
            database: "redis",
            public: true,
            backup: { schedule: "0 4 * * *", keep: 3 },
        });
        expect(file.services.empty.backup.keep).toBe(7);
        expect(file.services.off).toEqual({ database: "mysql", backup: false });
    });

    it("writes the version each database runs, so applying the file creates that version again", async () => {
        const apps = [
            app("shop", { appType: "MYSQL", version: "8.4" }),
            app("blog", { appType: "MARIADB", version: "11.8" }),
            app("db", { appType: "POSTGRES", version: "19" }),
            app("old", { appType: "MYSQL" }),
        ];
        const { file, yaml } = await exported(...apps);
        // By the major, which names one series, so the file still reads once the template moves to 8.5 or 11.9.
        expect(file.services.shop.database).toBe("mysql@8");
        expect(file.services.blog.database).toBe("mariadb@11");
        expect(file.services.db.database).toBe("postgres@19");
        expect(file.services.old.database).toBe("mysql");
        expect(yaml).toContain(
            "# old runs a version fastploy.yaml does not offer. Applying the file elsewhere creates the recommended version.",
        );
        const parsed = parseFastployFile(yaml);
        expect(parsed.issues).toEqual([]);
        const desired = desiredServices(parsed.file?.services ?? {}, {
            github: null,
            vaultLinked: false,
            registries: [],
        });
        expect(Object.fromEntries(desired.map(({ name, version }) => [name, version]))).toEqual({
            blog: "11.8",
            db: "19",
            old: undefined,
            shop: "8.4",
        });
        for (const current of apps) {
            const service = desired.find(({ name }) => name === current.name);
            expect(service && planService(service, current, "stack-1").action).not.toBe("blocked");
        }
    });

    it("writes the extensions a database will start with, or is still being given", async () => {
        const extension = (name: string, state: object) => ({ name, defaultVersion: "", comment: "", ...state });
        mocks.extensions.mockResolvedValue([
            extension("pg_trgm", { planned: true }),
            extension("postgis", { planned: false }),
            extension("vector", { waiting: true, problem: "PostgreSQL refused." }),
        ]);
        const { file } = await exported(app("db", { appType: "POSTGRES" }));
        expect(file.services.db).toEqual({ database: "postgres", extensions: ["pg_trgm", "vector"] });
    });

    it("keeps the extensions the file created when the database cannot say which it has", async () => {
        mocks.extensions.mockRejectedValue(new Error("Start db and try again."));
        const { file, yaml } = await exported(
            app("db", {
                appType: "POSTGRES",
                settings: settings({ connectionPooling: true, connectionPoolSize: 30 }),
                extensions: ["pg_trgm"],
            }),
            app("bare", { appType: "POSTGRES" }),
        );
        expect(file.services.db).toEqual({ database: "postgres", pooler: { size: 30 }, extensions: ["pg_trgm"] });
        expect(file.services.bare).toEqual({ database: "postgres" });
        expect(yaml).toContain("# db is not running, so its extensions may be missing below.");
    });

    it("writes protection back with its secret listed, so the exported file plans no change to it", async () => {
        const image = (protection: string) =>
            settings({ sourceType: "CONTAINER", containerImageSource: "nginx:1", protection });
        const apps = [
            app("admin", { settings: image("TEAM") }),
            app("preview", {
                settings: image("PASSWORD"),
                basicAuths: [{ username: "preview", passwordVariable: "PREVIEW_PASSWORD" }],
            }),
            app("legacy", { settings: image("PASSWORD"), basicAuths: [{ username: "alice", passwordVariable: null }] }),
            app("open", { settings: image("NONE"), basicAuths: [{ username: "old", passwordVariable: "OLD" }] }),
        ];
        const { file, yaml } = await exported(...apps);
        expect(file.services.admin.protection).toBe("team");
        expect(file.services.preview).toMatchObject({
            protection: { password: { username: "preview", secret: "PREVIEW_PASSWORD" } },
            secrets: ["PREVIEW_PASSWORD"],
        });
        expect(file.services.legacy.protection).toBeUndefined();
        expect(file.services.open.protection).toBeUndefined();
        expect(yaml).toContain(
            "# legacy keeps the password protection set in the dashboard. To declare it here, name its password with a secret under protection.password.",
        );
        const parsed = parseFastployFile(yaml);
        expect(parsed.issues).toEqual([]);
        const desired = desiredServices(parsed.file?.services ?? {}, {
            github: null,
            vaultLinked: false,
            registries: [],
        });
        for (const current of apps) {
            const service = desired.find(({ name }) => name === current.name);
            expect(service && planService(service, current, "stack-1").changes).toEqual([]);
        }
    });

    it("writes public: false for a web App nobody reaches yet, so applying keeps it private", async () => {
        const web = { settings: settings(linked), ports: [{ port: 3000, protocol: "TCP" as const }] };
        const apps = [
            app("private", web),
            app("routed", { ...web, domains: [{ hostname: "shop.example.com", pathPrefix: "/", port: 3000 }] }),
            app("built-in", { ...web, generatedDomains: ["web.acme.fastploy.app"] }),
            app("dns", { settings: settings(linked), ports: [{ port: 53, protocol: "UDP" }] }),
            app("worker", { settings: settings(linked) }),
        ];
        const { file } = await exported(...apps);
        expect(file.services.private.public).toBe(false);
        for (const name of ["routed", "built-in", "dns", "worker"]) expect(file.services[name].public).toBeUndefined();
        expect(roundTrip(file, apps)).toEqual({ private: [], routed: [], "built-in": [], dns: [], worker: [] });
    });

    it("writes public TCP/UDP ports with only what differs from the defaults, and plans no change back", async () => {
        const apps = [
            app("media", {
                settings: settings(linked),
                ports: [
                    { port: 7880, protocol: "TCP" },
                    { port: 30882, protocol: "UDP" },
                    { port: 30882, protocol: "TCP" },
                ],
                exposures: [
                    { port: 30882, publicPort: 30882, protocol: "TCP", keepClientAddress: false },
                    { port: 30882, publicPort: 30882, protocol: "UDP", keepClientAddress: false },
                    { port: 30882, publicPort: 30883, protocol: "UDP", keepClientAddress: true },
                ],
                generatedDomains: ["media.acme.fastploy.app"],
            }),
            app("worker", { settings: settings(linked) }),
        ];
        const { file } = await exported(...apps);
        expect(file.services.media.expose).toEqual([
            { port: 30882, public: 30882 },
            { port: 30882, public: 30882, protocol: "udp" },
            { port: 30882, public: 30883, protocol: "udp", keepClientAddress: true },
        ]);
        expect(file.services.worker.expose).toBeUndefined();
        expect(roundTrip(file, apps)).toEqual({ media: [], worker: [] });
    });

    it("lists a port only an exposure names under ports, so the exported file is valid", async () => {
        const relay = app("relay", {
            settings: settings(linked),
            ports: [{ port: 8080, protocol: "TCP" }],
            exposures: [{ port: 3478, publicPort: 30478, protocol: "UDP", keepClientAddress: false }],
            generatedDomains: ["relay.acme.fastploy.app"],
        });
        const { file } = await exported(relay);
        expect(file.services.relay.ports).toEqual([8080, { port: 3478, protocol: "udp" }]);
        expect(roundTrip(file, [relay])).toEqual({ relay: ["port 3478/udp added"] });
    });

    it("leaves Docker build args in the dashboard and says so, so applying the file keeps them", async () => {
        const apps = [
            app("web", {
                settings: settings({
                    ...linked,
                    buildMethod: "DOCKERFILE",
                    dockerBuildArgs: '{"APP_MODE":"customer"}',
                }),
            }),
            app("api", { settings: settings({ ...linked, dockerBuildArgs: "{}" }) }),
        ];
        const { file, gaps, yaml } = await exported(...apps);
        expect(gaps).toEqual([]);
        expect(yaml).not.toContain("customer");
        expect(file.services.web.build).toEqual({ method: "dockerfile" });
        expect(yaml).toContain(
            "# web keeps the Docker build args set in the dashboard, whose values may be secret. To declare them here, write them under build.args.",
        );
        expect(yaml).not.toContain("# api keeps the Docker build args");
        expect(roundTrip(file, apps)).toEqual({ web: [], api: [] });
    });

    it("says which start and stop settings the file can't declare, so applying it keeps them", async () => {
        const apps = [
            app("db", {
                settings: settings(linked),
                unmanaged: { stopSignal: "SIGINT", stopGracePeriodSeconds: 90, healthCheckStartIntervalSeconds: 2 },
            }),
            app("web", {
                settings: settings(linked),
                unmanaged: { stopSignal: null, stopGracePeriodSeconds: null, healthCheckStartIntervalSeconds: 5 },
            }),
        ];
        const { yaml } = await exported(...apps);
        expect(yaml).toContain(
            "# db keeps the stop signal SIGINT, 90 seconds to stop, and health checks every 2 seconds while it starts, which fastploy.yaml can't declare yet. Applying the file leaves them as they are.",
        );
        expect(yaml).not.toContain("# web keeps");
    });

    it("writes the variables marked Used at build under build.env, and applying them changes nothing", async () => {
        const apps = [
            app("web", { settings: settings({ ...linked, buildVariableNames: ["NPM_TOKEN", "SENTRY_AUTH_TOKEN"] }) }),
            app("api", { settings: settings(linked) }),
        ];
        const { file } = await exported(...apps);
        expect(file.services.web.build).toEqual({ env: ["NPM_TOKEN", "SENTRY_AUTH_TOKEN"] });
        expect(file.services.api.build).toBeUndefined();
        expect(roundTrip(file, apps)).toEqual({ web: [], api: [] });
    });

    it("plans a service built from another repository than the linked one as a change of repository", async () => {
        const other = {
            ...linked,
            githubRepositoryId: "43",
            githubRepositoryName: "other",
            gitUrl: "https://github.com/acme/other.git",
        };
        const apps = [app("shop", { settings: settings(linked) }), app("other", { settings: settings(other) })];
        const { file } = await exported(...apps);
        expect(roundTrip(file, apps)).toEqual({ shop: [], other: ["repository: acme/other → acme/shop"] });
    });

    it("leaves out what the file cannot express yet, and says why", async () => {
        const { file, gaps, yaml } = await exported(
            app("My App"),
            app("environment"),
            app("git", { settings: settings({ sourceType: "GIT" }) }),
            app("legacy", { appType: "CASSANDRA" }),
        );
        expect(file.services).toEqual({});
        expect(gaps.map(({ app: name }) => name)).toEqual(["environment", "git", "legacy", "My App"]);
        expect(yaml).toContain("# Left out git: it builds from a Git URL");
        expect(gaps[2].reason).toBe("its database engine has no fastploy.yaml name.");
        expect(gaps[3].reason).toBe("rename it to lowercase letters, digits and hyphens first.");
    });

    it("refuses an Environment of another Organization", async () => {
        mocks.environment.mockResolvedValue(null);
        await expect(fileExportService.export("org", "env")).rejects.toThrow("Environment not found.");
    });

    it("writes traffic protection that is on, a database's allowed addresses alone, and plans no change back", async () => {
        const image = (patch: Partial<ManagedSettings>) =>
            settings({ sourceType: "CONTAINER", containerImageSource: "nginx:1", ...patch });
        const apps = [
            app("api", {
                settings: image({
                    rateLimit: "CUSTOM",
                    rateLimitAverage: 120,
                    rateLimitPeriod: "MINUTE",
                    rateLimitBurst: 20,
                    rateLimitConcurrent: 5,
                    allowedAddresses: ["203.0.113.7", "2001:db8::/32"],
                    securityHeaders: true,
                }),
            }),
            app("site", { settings: image({ rateLimit: "NORMAL" }) }),
            app("plain", { settings: image({}) }),
            app("db", { appType: "POSTGRES", settings: settings({ allowedAddresses: ["198.51.100.0/24"] }) }),
        ];
        const { file, yaml } = await exported(...apps);
        expect(file.services.api.traffic).toEqual({
            rateLimit: { average: 120, per: "minute", burst: 20, concurrent: 5 },
            allow: ["203.0.113.7", "2001:db8::/32"],
            securityHeaders: true,
        });
        expect(file.services.site.traffic).toEqual({ rateLimit: "normal" });
        expect(file.services.plain.traffic).toBeUndefined();
        expect(file.services.db.traffic).toEqual({ allow: ["198.51.100.0/24"] });
        const parsed = parseFastployFile(yaml);
        expect(parsed.issues).toEqual([]);
        const desired = desiredServices(parsed.file?.services ?? {}, {
            github: null,
            vaultLinked: false,
            registries: [],
        });
        for (const current of apps.filter(({ name }) => name !== "plain")) {
            const service = desired.find(({ name }) => name === current.name);
            expect(service && planService(service, current, "stack-1").changes).toEqual([]);
        }
    });
});
