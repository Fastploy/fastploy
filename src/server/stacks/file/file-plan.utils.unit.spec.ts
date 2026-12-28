import type { DesiredService, ExposureSpec, ManagedSettings } from "./file-desired-state.utils";
import {
    type CurrentService,
    chosenImages,
    planOrphan,
    planService,
    runningCommit,
    withDeployedImages,
    withImageCheck,
    withKeptPublicPorts,
    withPublicPorts,
} from "./file-plan.utils";
import { planCheck } from "./file-plan-check.utils";

const desired = (patch: Partial<DesiredService> = {}): DesiredService => ({
    name: "web",
    appType: "APP",
    settings: {},
    env: {},
    secrets: [],
    dependsOn: [],
    ...patch,
});
const current = (patch: Partial<CurrentService> = {}): CurrentService => ({
    appId: "app-web",
    name: "web",
    appType: "APP",
    settings: {
        replicas: 1,
        containerImageSource: "nginx:1",
        dockerBuildArgs: '{"A":"1"}',
    } as Required<ManagedSettings>,
    ports: [{ port: 3000, protocol: "TCP" }],
    exposures: [],
    domains: [],
    generatedDomains: [],
    basicAuths: [],
    volumes: [],
    cronJobs: [],
    extensions: [],
    publicAccess: false,
    variables: { MODE: "dev" },
    fileImage: null,
    stack: { id: "stack-1", name: "shop" },
    registry: null,
    imageDigest: null,
    ...patch,
});

describe("planService", () => {
    it("tells empty args from none, since only none runs the image's command", () => {
        const plan = (wanted: string | null, saved: string | null) =>
            planService(
                desired({ settings: { entrypoint: null, startCommand: wanted } }),
                current({ settings: { ...current().settings, entrypoint: null, startCommand: saved } }),
                "stack-1",
            ).changes;
        expect(plan("", null)).toEqual(["args: none → []"]);
        expect(plan(null, "")).toEqual(["args: [] → none"]);
        expect(plan("", "")).toEqual([]);
        expect(plan("--port 3000", "--port 3000")).toEqual([]);
    });

    it("compares commands by the words they run, however they are quoted", () => {
        const plan = (wanted: ManagedSettings, saved: ManagedSettings) =>
            planService(
                desired({ settings: wanted }),
                current({ settings: { ...current().settings, ...saved } }),
                "stack-1",
            ).changes;
        expect(plan({ startCommand: "--name 'a b'" }, { startCommand: '--name "a b"' })).toEqual([]);
        expect(plan({ entrypoint: "sh  -c run" }, { entrypoint: '"sh" -c run' })).toEqual([]);
        expect(plan({ entrypoint: "" }, { entrypoint: null })).toEqual([]);
        expect(plan({ entrypoint: "sh -c 'a b'" }, { entrypoint: "sh -c a b" })).toHaveLength(1);
    });

    it("summarizes a new service", () => {
        expect(
            planService(
                desired({
                    settings: { containerImageSource: "nginx:1" },
                    domains: [{ hostname: "shop.test", pathPrefix: "/api", port: 3000 }],
                    generatedDomain: "assign",
                    volumes: [{ containerMountPath: "/data", size: 1, maxSize: 102_400, sharedAccess: false }],
                    cronJobs: [
                        { name: "nightly", schedule: "0 6 * * *", command: "x", timeoutMinutes: 60, enabled: true },
                    ],
                    backup: { schedule: "0 3 * * *", retentionCount: 7, defaultStorage: "Fastploy Backups" },
                }),
                undefined,
                "stack-1",
            ),
        ).toEqual({
            service: "web",
            action: "create",
            changes: [
                "image nginx:1",
                "domain shop.test/api",
                "a public address on the platform domain",
                "volume /data",
                "cron job nightly",
                "backups 0 3 * * * UTC, keep 7, to Fastploy Backups",
            ],
        });
        expect(planService(desired(), undefined, "stack-1").changes).toEqual(["built from the repository"]);
        expect(planService(desired({ engine: "redis", appType: "REDIS" }), undefined, "s").changes).toEqual([
            "database redis",
        ]);
    });

    it("lists changed settings in the file's words, naming credentials without showing them", () => {
        const plan = planService(
            desired({
                settings: {
                    replicas: 2,
                    containerImageSource: "nginx:1",
                    dockerBuildArgs: '{"A":"2"}',
                    preDeployCommand: "",
                },
                env: { MODE: "prod", NEW: "1" },
            }),
            current(),
            "stack-1",
        );
        expect(plan).toEqual({
            service: "web",
            action: "update",
            changes: ["build args changes", "replicas: 1 → 2", "env MODE changes", "env NEW added"],
        });
        expect(
            planService(desired({ settings: { cpuReservation: 500, memoryLimit: 1_536 } }), current(), "stack-1")
                .changes,
        ).toEqual(["cpu: none → 0.5 CPU", "memory limit: none → 1536MB"]);
        expect(planService(desired({ settings: { replicas: 1 }, env: { MODE: "dev" } }), current(), "stack-1")).toEqual(
            {
                service: "web",
                action: "unchanged",
                changes: [],
            },
        );
    });

    it("lists what a list setting adds and removes instead of both lists, and ignores a new order", () => {
        const keys = ["AUTH_SECRET", "CRON_SECRET", "LICENSE_PUBLIC_KEY"];
        const running = current({
            settings: { ...current().settings, vaultKeys: keys, buildVariableNames: ["NPM_TOKEN"] },
        });
        const changes = (settings: ManagedSettings) => planService(desired({ settings }), running, "stack-1").changes;
        expect(changes({ vaultKeys: ["ADMIN_CLAIM_TOKEN", ...keys] })).toEqual([
            "secrets from Zeeli Vault: adds ADMIN_CLAIM_TOKEN",
        ]);
        expect(changes({ vaultKeys: ["AUTH_SECRET", "NEW_KEY"], buildVariableNames: [] })).toEqual([
            "build env: removes NPM_TOKEN",
            "secrets from Zeeli Vault: adds NEW_KEY; removes CRON_SECRET, LICENSE_PUBLIC_KEY",
        ]);
        expect(changes({ vaultKeys: [...keys].reverse() })).toEqual([]);
    });

    it("applies traffic protection live, in the file's words", () => {
        const plan = planService(
            desired({
                settings: {
                    rateLimit: "STRICT",
                    allowedAddresses: ["203.0.113.7", "10.0.0.0/8"],
                    securityHeaders: true,
                },
            }),
            current({
                settings: { ...current().settings, rateLimit: "OFF", allowedAddresses: [], securityHeaders: false },
            }),
            "stack-1",
        );
        expect(plan).toMatchObject({ action: "update", live: true });
        expect(plan.changes).toEqual([
            "rate limit: off → strict",
            "allowed addresses: adds 203.0.113.7, 10.0.0.0/8",
            "security headers: false → true",
        ]);
    });

    it("shows protection in the file's words, and the password by its username and secret only", () => {
        const protect = (patch: Partial<DesiredService>, now: Partial<CurrentService> = {}) =>
            planService(desired(patch), current(now), "stack-1").changes;
        const team = { protection: "TEAM" } as Required<ManagedSettings>;
        const preview = { username: "preview", secret: "PREVIEW_PASSWORD" };
        expect(protect({ settings: { protection: "TEAM" } })).toEqual(["protection: none → team"]);
        expect(protect({ settings: { protection: "NONE" } }, { settings: team })).toEqual(["protection: team → none"]);
        expect(protect({ settings: { protection: "TEAM" } }, { settings: team })).toEqual([]);
        expect(protect({ settings: { protection: "PASSWORD" }, passwordProtection: preview })).toEqual([
            "password: none → preview from PREVIEW_PASSWORD",
            "protection: none → password",
        ]);
        const dashboard = [
            { username: "alice", passwordVariable: null },
            { username: "bob", passwordVariable: "OLD_PASSWORD" },
        ];
        expect(protect({ passwordProtection: preview }, { basicAuths: dashboard })).toEqual([
            "password: alice with a dashboard password, bob from OLD_PASSWORD → preview from PREVIEW_PASSWORD",
        ]);
        expect(
            protect(
                { passwordProtection: preview },
                { basicAuths: [{ username: "preview", passwordVariable: "PREVIEW_PASSWORD" }] },
            ),
        ).toEqual([]);
        expect(
            planService(
                desired({ settings: { protection: "TEAM" }, passwordProtection: undefined }),
                undefined,
                "stack-1",
            ).changes,
        ).toEqual(["built from the repository", "team login"]);
        expect(
            planService(desired({ settings: { protection: "PASSWORD" }, passwordProtection: preview }), undefined, "s")
                .changes,
        ).toEqual(["built from the repository", "a password for preview"]);
    });

    it("applies a protection change live, and deploys for a new password credential", () => {
        const team = current({ settings: { ...current().settings, protection: "TEAM" } });
        expect(planService(desired({ settings: { protection: "NONE" } }), team, "stack-1")).toEqual({
            service: "web",
            action: "update",
            changes: ["protection: team → none"],
            live: true,
        });
        const preview = { username: "preview", secret: "PREVIEW_PASSWORD" };
        const stored = current({ basicAuths: [{ username: "preview", passwordVariable: "PREVIEW_PASSWORD" }] });
        expect(
            planService(
                desired({ settings: { protection: "PASSWORD" }, passwordProtection: preview }),
                stored,
                "stack-1",
            ).live,
        ).toBe(true);
        expect(
            planService(
                desired({ settings: { protection: "PASSWORD" }, passwordProtection: preview }),
                current(),
                "stack-1",
            ).live,
        ).toBeUndefined();
    });

    it("lists added and removed ports, domains, cron jobs, Volumes and backups", () => {
        const plan = planService(
            desired({
                ports: [{ port: 8080, protocol: "TCP" }],
                domains: [{ hostname: "new.test", pathPrefix: "/", port: 8080 }],
                cronJobs: [
                    { name: "a", schedule: "0 1 * * *", command: "x", timeoutMinutes: 60, enabled: true },
                    { name: "b", schedule: "0 2 * * *", command: "y", timeoutMinutes: 60, enabled: true },
                ],
                volumes: [
                    { containerMountPath: "/data", size: 2_048, maxSize: 102_400, sharedAccess: false },
                    { containerMountPath: "/cache", size: 10, maxSize: 102_400, sharedAccess: false },
                ],
                backup: { schedule: "0 3 * * *", retentionCount: 7 },
            }),
            current({
                domains: [{ hostname: "old.test", pathPrefix: "/", port: 3000 }],
                cronJobs: [
                    { name: "a", schedule: "0 0 * * *", command: "x", timeoutMinutes: 60, enabled: true },
                    { name: "c", schedule: "0 0 * * *", command: "z", timeoutMinutes: 60, enabled: true },
                ],
                volumes: [
                    {
                        id: "v",
                        containerMountPath: "/data",
                        size: 1_024,
                        maxSize: 102_400,
                        sharedAccess: false,
                    },
                ],
            }),
            "stack-1",
        );
        expect(plan.changes).toEqual([
            "port 8080/tcp added",
            "port 3000/tcp removed",
            "domain new.test added",
            "domain old.test removed",
            "volume /cache added",
            "cron job b added",
            "cron job c removed",
            "cron job a changes",
            "volume /data: 1 GB → 2 GB",
            "backups 0 3 * * * UTC, keep 7",
        ]);
    });

    it("moves an App domain to another port that both remain, as a change of that App domain", () => {
        const ports: CurrentService["ports"] = [
            { port: 9000, protocol: "TCP" },
            { port: 3000, protocol: "TCP" },
        ];
        const plan = planService(
            desired({ ports, domains: [{ hostname: "web.example.test", pathPrefix: "/", port: 9000 }] }),
            current({
                ports: [...ports].reverse(),
                domains: [{ hostname: "web.example.test", pathPrefix: "/", port: 3000 }],
            }),
            "stack-1",
        );
        expect(plan).toMatchObject({ action: "update", changes: ["domain web.example.test changes"] });
    });

    it("removes the generated domains of a service the file makes private, and keeps them without public", () => {
        const assigned = current({
            domains: [{ hostname: "shop.example.com", pathPrefix: "/", port: 3000 }],
            generatedDomains: ["shop-web.acme.fastploy.app"],
        });
        expect(planService(desired({ generatedDomain: "remove" }), assigned, "stack-1")).toMatchObject({
            action: "update",
            changes: ["generated domain shop-web.acme.fastploy.app removed"],
        });
        expect(planService(desired({ generatedDomain: "remove" }), current(), "stack-1").action).toBe("unchanged");
        const listed = { hostname: "shop-web.acme.fastploy.app", pathPrefix: "/", port: 3000 };
        expect(
            planService(desired({ generatedDomain: "remove", domains: [listed] }), assigned, "stack-1").changes,
        ).not.toContain("generated domain shop-web.acme.fastploy.app removed");
        expect(planService(desired(), assigned, "stack-1").action).toBe("unchanged");
    });

    it("names the repository a service would build from instead, by owner and name", () => {
        const repository = (githubRepositoryId: string, githubRepositoryName: string): ManagedSettings => ({
            sourceType: "GITHUB",
            githubRepositoryId,
            githubRepositoryOwner: "acme",
            githubRepositoryName,
            gitUrl: `https://github.com/acme/${githubRepositoryName}.git`,
        });
        const plan = (wanted: ManagedSettings, running: ManagedSettings) =>
            planService(
                desired({ settings: wanted }),
                current({ settings: running as Required<ManagedSettings> }),
                "stack-1",
            );
        expect(plan(repository("2", "replacement"), repository("1", "original"))).toMatchObject({
            action: "update",
            changes: ["repository: acme/original → acme/replacement"],
        });
        expect(plan(repository("2", "shop"), repository("1", "shop")).changes).toEqual([
            "repository: acme/shop → acme/shop (another repository of that name)",
        ]);
        const fromUrl: ManagedSettings = { sourceType: "GIT", gitUrl: "https://code.example.com/shop.git" };
        expect(plan(repository("1", "shop"), fromUrl).changes).toEqual([
            "source: GIT → GITHUB",
            "repository: none → acme/shop",
        ]);
        expect(plan(repository("1", "shop"), repository("1", "shop")).action).toBe("unchanged");
        expect(plan({ sourceType: "CONTAINER" }, { sourceType: "CONTAINER" }).action).toBe("unchanged");
    });

    it("notices a public address to add, a data volume to grow and backups to change", () => {
        expect(planService(desired({ generatedDomain: "assign" }), current(), "stack-1").changes).toEqual([
            "gets a public address on the platform domain",
        ]);
        expect(
            planService(
                desired({ generatedDomain: "assign" }),
                current({ generatedDomains: ["web.fastploy.app"] }),
                "s",
            ).changes,
        ).toEqual([]);
        const database = current({
            appType: "POSTGRES",
            volumes: [
                {
                    id: "v",
                    containerMountPath: "/var/lib/fp-postgres",
                    size: 10_240,
                    maxSize: 102_400,
                    sharedAccess: false,
                },
            ],
            backup: { schedule: "0 3 * * *", retentionCount: 7, storage: "r2", enabled: true },
        });
        expect(
            planService(
                desired({
                    appType: "POSTGRES",
                    dataVolumeSize: 20_480,
                    backup: { schedule: "0 4 * * *", retentionCount: 7 },
                }),
                database,
                "stack-1",
            ).changes,
        ).toEqual(["database volume: 10 GB → 20 GB", "backups change: backups 0 4 * * * UTC, keep 7, to r2"]);
        expect(
            planService(
                desired({ appType: "POSTGRES", backup: { schedule: "0 3 * * *", retentionCount: 7 } }),
                database,
                "stack-1",
            ).action,
        ).toBe("unchanged");
    });

    it("says when backups turn off or on again, and keeps their storage when the file names none", () => {
        const backup = { schedule: "0 3 * * *", retentionCount: 7, storage: "r2" };
        const withBackup = (enabled: boolean) => current({ appType: "POSTGRES", backup: { ...backup, enabled } });
        const plan = (wanted: DesiredService["backup"], enabled: boolean) =>
            planService(
                desired({ appType: "POSTGRES", engine: "postgres", backup: wanted }),
                withBackup(enabled),
                "stack-1",
            ).changes;
        expect(plan(false, true)).toEqual(["backups off"]);
        expect(plan(false, false)).toEqual([]);
        const unnamed = { schedule: "0 3 * * *", retentionCount: 7, defaultStorage: "Fastploy Backups" };
        expect(plan(unnamed, true)).toEqual([]);
        expect(plan(unnamed, false)).toEqual(["backups on: backups 0 3 * * * UTC, keep 7, to r2"]);
        const byDefault = { schedule: "0 3 * * *", retentionCount: 7, defaultStorage: "Fastploy Backups" } as const;
        expect(plan({ ...byDefault, byDefault: true }, false)).toEqual([]);
        expect(plan({ ...byDefault, retentionCount: 30, byDefault: true }, true)).toEqual([]);
    });

    it("moves backups to other storage with a new schedule, says the old ones stay, and manages the continuous schedule apart", () => {
        const daily = { schedule: "0 3 * * *", retentionCount: 7, storage: "Fastploy Backups", enabled: true };
        const continuousBackup = { ...daily, continuous: true as const };
        const plan = (backup: DesiredService["backup"], stored = { backup: daily, continuousBackup }) =>
            planService(
                desired({ appType: "POSTGRES", engine: "postgres", backup }),
                current({ appType: "POSTGRES", ...stored }),
                "stack-1",
            );
        expect(plan({ schedule: "0 3 * * *", retentionCount: 7, storage: "r2" })).toMatchObject({
            action: "update",
            live: true,
            changes: [
                "backups move: backups 0 3 * * * UTC, keep 7, to r2; the old schedule is turned off and keeps its Backups",
            ],
        });
        expect(plan({ schedule: "0 * * * *", retentionDays: 7, storage: "r2", continuous: true }).changes).toEqual([
            "backups move: backups 0 * * * * UTC, keep 7 days, continuous, to r2; the old schedule is turned off and keeps its Backups",
        ]);
        expect(plan({ schedule: "0 * * * *", retentionCount: 7, continuous: true }).changes).toEqual([
            "backups change: backups 0 * * * * UTC, keep 7, continuous, to Fastploy Backups",
        ]);
        expect(
            plan({ schedule: "0 3 * * *", retentionCount: 7 }, { backup: continuousBackup, continuousBackup }).changes,
        ).toEqual(["backups 0 3 * * * UTC, keep 7"]);
        expect(plan(false).changes).toEqual(["backups off"]);
        expect(plan({ schedule: "0 4 * * *", retentionCount: 7 }).changes).toEqual([
            "backups change: backups 0 4 * * * UTC, keep 7, to Fastploy Backups",
        ]);
        expect(plan({ schedule: "0 3 * * *", retentionCount: 7 }).action).toBe("unchanged");
    });

    it("grows Volumes live, and deploys the service for a Volume it adds", () => {
        const data = { id: "v", containerMountPath: "/data", size: 1_024, maxSize: 10_240, sharedAccess: false };
        const grown = { containerMountPath: "/data", size: 2_048, maxSize: 20_480, sharedAccess: false };
        const app = current({ volumes: [data] });
        expect(planService(desired({ volumes: [grown] }), app, "stack-1")).toEqual({
            service: "web",
            action: "update",
            changes: ["volume /data: 1 GB → 2 GB", "volume /data grows to at most: 10 GB → 20 GB"],
            live: true,
        });
        const database = current({ appType: "POSTGRES", volumes: [data] });
        expect(planService(desired({ appType: "POSTGRES", dataVolumeMax: 20_480 }), database, "stack-1")).toMatchObject(
            { changes: ["database volume grows to at most: 10 GB → 20 GB"], live: true },
        );
        const added = planService(
            desired({ volumes: [grown, { ...grown, containerMountPath: "/cache" }] }),
            app,
            "stack-1",
        );
        expect(added.changes[0]).toBe("volume /cache added");
        expect(added.live).toBeUndefined();
    });

    it("applies a database's backups, pooler and extensions live, and deploys it for anything else", () => {
        const database = current({ appType: "POSTGRES", extensions: ["vector"], variables: {} });
        database.settings = { ...database.settings, connectionPooling: false, connectionPoolSize: 20 };
        const postgres = (patch: Partial<DesiredService>) =>
            desired({ appType: "POSTGRES", engine: "postgres", ...patch });
        expect(
            planService(
                postgres({
                    settings: { connectionPooling: true, connectionPoolSize: 30 },
                    extensions: ["postgis", "vector"],
                    backup: { schedule: "0 3 * * *", retentionCount: 7 },
                }),
                database,
                "stack-1",
            ),
        ).toEqual({
            service: "web",
            action: "update",
            changes: [
                "backups 0 3 * * * UTC, keep 7",
                "pooler: false → true",
                "pooler size: 20 → 30",
                "extension postgis added",
            ],
            live: true,
        });
        const mixed = planService(
            postgres({ settings: { connectionPooling: true, memoryLimit: 512 } }),
            database,
            "stack-1",
        );
        expect(mixed.changes).toEqual(["memory limit: none → 512MB", "pooler: false → true"]);
        expect(mixed.live).toBeUndefined();
        expect(planService(postgres({ extensions: [] }), database, "stack-1").action).toBe("unchanged");
        expect(
            planService(
                postgres({ settings: { connectionPooling: true }, extensions: ["vector"] }),
                undefined,
                "stack-1",
            ).changes,
        ).toEqual(["database postgres", "a connection pooler", "extension vector"]);
    });

    it("opens PostgreSQL, Redis and MongoDB live, restarts MySQL and MariaDB for it, and leaves it alone unless the file says", () => {
        const redis = current({ appType: "REDIS", variables: {} });
        const plan = (appType: string, publicAccess: boolean | undefined, now = redis) =>
            planService(desired({ appType, engine: "redis", publicAccess }), { ...now, appType }, "stack-1");
        expect(plan("REDIS", true)).toEqual({
            service: "web",
            action: "update",
            changes: ["public access on"],
            live: true,
        });
        expect(plan("MYSQL", true)).toEqual({ service: "web", action: "update", changes: ["public access on"] });
        expect(plan("MARIADB", false, { ...redis, publicAccess: true }).changes).toEqual(["public access off"]);
        expect(plan("REDIS", undefined, { ...redis, publicAccess: true }).action).toBe("unchanged");
        expect(plan("REDIS", true, { ...redis, publicAccess: true }).action).toBe("unchanged");
        expect(
            planService(desired({ appType: "REDIS", engine: "redis", publicAccess: true }), undefined, "stack-1")
                .changes,
        ).toEqual(["database redis", "public access over TLS"]);
    });

    it.each<[string, Partial<DesiredService>, Partial<CurrentService>, string]>([
        ["another Stack's App", {}, { stack: { id: "other", name: "blog" } }, "belongs to Stack blog"],
        ["an App becoming a database", { appType: "POSTGRES" }, {}, "web is an App today."],
        ["a database becoming an App", {}, { appType: "MYSQL" }, "web is a database today."],
        ["a database changing engine", { appType: "POSTGRES" }, { appType: "MYSQL" }, "runs another database engine"],
        [
            "a database changing its PostgreSQL major",
            { appType: "POSTGRES", engine: "postgres", version: "18" },
            { appType: "POSTGRES", version: "19" },
            "web runs PostgreSQL 19. Write postgres@19: changing the version upgrades the data, which its Version settings in the dashboard do",
        ],
        [
            "a database changing its MySQL series",
            { appType: "MYSQL", engine: "mysql", version: "9.7" },
            { appType: "MYSQL", version: "8.4" },
            "web runs MySQL 8.4. Write mysql@8: changing the version upgrades the data, which its Version settings in the dashboard do, not fastploy.yaml.",
        ],
        [
            "a shrinking Volume",
            { volumes: [{ containerMountPath: "/d", size: 1, maxSize: 102_400, sharedAccess: false }] },
            {
                volumes: [{ id: "v", containerMountPath: "/d", size: 2, maxSize: 102_400, sharedAccess: false }],
            },
            "Volume /d cannot shrink from 2 MB",
        ],
        [
            "a Volume that replicas start sharing",
            { volumes: [{ containerMountPath: "/d", size: 2, maxSize: 102_400, sharedAccess: true }] },
            {
                volumes: [{ id: "v", containerMountPath: "/d", size: 2, maxSize: 102_400, sharedAccess: false }],
            },
            "Volume /d cannot change whether replicas share it. Create a new Volume at another path",
        ],
        [
            "a growing Volume that replicas stop sharing",
            { volumes: [{ containerMountPath: "/d", size: 4, maxSize: 102_400, sharedAccess: false }] },
            {
                volumes: [{ id: "v", containerMountPath: "/d", size: 2, maxSize: 102_400, sharedAccess: true }],
            },
            "cannot change whether replicas share it",
        ],
        [
            "a removed Volume",
            { volumes: [] },
            {
                volumes: [{ id: "v", containerMountPath: "/d", size: 2, maxSize: 102_400, sharedAccess: false }],
            },
            "Removing Volume /d deletes its data",
        ],
        [
            "a shrinking database volume",
            { appType: "POSTGRES", dataVolumeSize: 1 },
            {
                appType: "POSTGRES",
                volumes: [{ id: "v", containerMountPath: "/d", size: 2, maxSize: 102_400, sharedAccess: false }],
            },
            "The database volume cannot shrink from 2 MB.",
        ],
    ])("blocks %s", (_, wanted, stored, reason) => {
        const plan = planService(desired(wanted), current(stored), "stack-1");
        expect(plan.action).toBe("blocked");
        expect(plan.reason).toContain(reason);
    });

    it("adopts an App outside any Stack, and keeps orphans running with a note on their data", () => {
        expect(
            planService(desired({ settings: { replicas: 1 } }), current({ stack: undefined }), "stack-1").action,
        ).toBe("unchanged");
        expect(planOrphan(current())).toEqual({
            service: "web",
            action: "orphaned",
            changes: ["no longer in fastploy.yaml; applying unlinks it, and it keeps running until you delete it"],
            hasData: false,
        });
        expect(planOrphan(current({ appType: "REDIS" }))).toMatchObject({
            changes: [
                "no longer in fastploy.yaml; applying unlinks it, and it keeps running with its data until you delete it",
            ],
            hasData: true,
        });
    });
});

describe("public TCP/UDP ports", () => {
    const exposure = (patch: Partial<ExposureSpec> = {}): ExposureSpec & { publicPort: number } => ({
        port: 30882,
        publicPort: 30882,
        protocol: "UDP",
        keepClientAddress: false,
        ...patch,
    });
    const free = (port: number, protocol: "TCP" | "UDP" = "UDP"): ExposureSpec => ({
        port,
        protocol,
        keepClientAddress: false,
    });

    it("deploys the service for each exposure it adds, points elsewhere or removes", () => {
        const plan = planService(
            desired({
                exposures: [
                    exposure(),
                    exposure({ protocol: "TCP", port: 7881 }),
                    exposure({ publicPort: 30883, keepClientAddress: true }),
                ],
            }),
            current({
                exposures: [
                    exposure({ protocol: "TCP" }),
                    exposure({ publicPort: 30883 }),
                    exposure({ publicPort: 30900, protocol: "TCP", port: 9000 }),
                ],
            }),
            "stack-1",
        );
        expect(plan).toEqual({
            service: "web",
            action: "update",
            changes: [
                "expose 30882/udp → 30882 added",
                "expose 30882/tcp → 30882 becomes expose 30882/tcp → 7881",
                "expose 30883/udp → 30882 becomes expose 30883/udp → 30882, keeping client addresses, so it answers only on the Servers running a replica",
                "expose 30900/tcp → 9000 removed",
            ],
        });
        expect(plan.live).toBeUndefined();
    });

    it("leaves the dashboard's exposures alone without expose, and lists a new service's", () => {
        const kept = current({ exposures: [exposure()] });
        expect(planService(desired(), kept, "stack-1").action).toBe("unchanged");
        expect(planService(desired({ exposures: [exposure()] }), kept, "stack-1").action).toBe("unchanged");
        expect(planService(desired({ exposures: [] }), kept, "stack-1").changes).toEqual([
            "expose 30882/udp → 30882 removed",
        ]);
        expect(planService(desired({ exposures: [exposure()] }), undefined, "stack-1").changes).toContain(
            "expose 30882/udp → 30882",
        );
    });

    it("blocks a public port another App of the Compute uses, over either protocol", () => {
        const wanted = desired({ exposures: [exposure()] });
        const plan = planService(wanted, undefined, "stack-1");
        const held = (protocol: string) =>
            new Map([[30882, [{ appId: "app-other", protocol, keepClientAddress: false }]]]);
        expect(withPublicPorts(plan, wanted, new Map())).toBe(plan);
        expect(withPublicPorts(plan, wanted, new Map([[30883, held("UDP").get(30882) ?? []]]))).toBe(plan);
        expect(withPublicPorts(plan, wanted, held("UDP"))).toEqual({
            service: "web",
            action: "blocked",
            changes: [],
            reason: "Public port 30882/UDP is already in use by another App. Choose another, or leave it empty for a free one.",
        });
        expect(withPublicPorts(plan, wanted, held("TCP")).reason).toBe(
            "Public port 30882 is already in use by another App over TCP. A public port belongs to one App, which may publish it over TCP and UDP both.",
        );
        const blocked = { service: "web", action: "blocked" as const, changes: [], reason: "Another reason." };
        expect(withPublicPorts(blocked, wanted, held("UDP"))).toBe(blocked);
        expect(withPublicPorts(plan, desired({ exposures: [free(7882)] }), held("UDP"))).toBe(plan);
    });

    it("keeps the number Fastploy picked for a port the file leaves without one, and picks one for a new port", () => {
        const stored = [exposure({ port: 7882, publicPort: 41234 }), exposure({ port: 7881, publicPort: 41235 })];
        expect(withKeptPublicPorts([free(7882), free(7883), free(7881, "TCP")], stored)).toEqual([
            { ...free(7882), publicPort: 41234 },
            free(7883),
            free(7881, "TCP"),
        ]);
        expect(withKeptPublicPorts([exposure({ port: 7881, publicPort: 41234 }), free(7882)], stored)).toEqual([
            exposure({ port: 7881, publicPort: 41234 }),
            free(7882),
        ]);
        const wanted = desired({ exposures: [free(7882), free(7883)] });
        const plan = planService(wanted, current({ exposures: stored }), "stack-1");
        expect(plan.changes).toEqual(["expose a free port/udp → 7883 added", "expose 41235/udp → 7881 removed"]);
    });
});

describe("images CI built", () => {
    const image = (fileImage: string) =>
        desired({ fileImage, settings: { sourceType: "CONTAINER", containerImageSource: fileImage } });
    const running = (containerImageSource: string, fileImage: string | null) =>
        current({
            fileImage,
            settings: { sourceType: "CONTAINER", containerImageSource } as Required<ManagedSettings>,
        });
    const deploys = (service: DesiredService, now?: CurrentService, wanted?: Record<string, string>) =>
        withDeployedImages([service], new Map(now ? [["web", now]] : []), wanted)[0].settings.containerImageSource;

    it("puts CI's tag or digest on the file's repository, and refuses another repository", () => {
        expect(deploys(image("ghcr.io/acme/web"), undefined, { web: "abc123" })).toBe("ghcr.io/acme/web:abc123");
        expect(deploys(image("ghcr.io/acme/web:1.0"), undefined, { web: "ghcr.io/acme/web:abc" })).toBe(
            "ghcr.io/acme/web:abc",
        );
        expect(() => deploys(image("ghcr.io/acme/web"), undefined, { web: "ghcr.io/evil/web:1" })).toThrow(
            "ghcr.io/evil/web:1 is another repository than ghcr.io/acme/web.",
        );
    });

    it("keeps the tag CI deployed while the file's image stays, and replaces it once the file's changes", () => {
        const deployed = running("ghcr.io/acme/web:abc123", "ghcr.io/acme/web:1.0");
        expect(deploys(image("ghcr.io/acme/web:1.0"), deployed)).toBe("ghcr.io/acme/web:abc123");
        expect(deploys(image("ghcr.io/acme/web:1.1"), deployed)).toBe("ghcr.io/acme/web:1.1");
        expect(deploys(image("ghcr.io/acme/web:1.0"), running("ghcr.io/acme/web:abc123", null))).toBe(
            "ghcr.io/acme/web:1.0",
        );
        expect(deploys(image("ghcr.io/acme/web"), running("ghcr.io/old/web:abc", "ghcr.io/acme/web"))).toBe(
            "ghcr.io/acme/web",
        );
    });

    it("takes images only for services of the file that run one", () => {
        const services = [image("ghcr.io/acme/web"), desired({ name: "worker", settings: { sourceType: "GITHUB" } })];
        expect(() => withDeployedImages(services, new Map(), { api: "v1" })).toThrow(
            "fastploy.yaml has no service named api.",
        );
        expect(() => withDeployedImages(services, new Map(), { worker: "v1" })).toThrow(
            "worker has no image in fastploy.yaml. Only services that run an image take one.",
        );
        expect(withDeployedImages(services, new Map())[1]).toBe(services[1]);
    });

    it("chooses an earlier release's images, then one tag for every image service, then the images named", () => {
        const services = [
            image("ghcr.io/acme/web"),
            { ...image("ghcr.io/acme/api"), name: "api" },
            desired({ name: "worker", settings: { sourceType: "GITHUB" } }),
        ];
        const pinned = `ghcr.io/acme/web:1@sha256:${"a".repeat(64)}`;
        const release = { web: pinned, api: "ghcr.io/old/api:1", worker: "ghcr.io/acme/w:1" };
        expect(chosenImages(services, { release })).toEqual({ web: pinned });
        expect(chosenImages(services, { tag: "v2" })).toEqual({ web: "v2", api: "v2" });
        expect(chosenImages(services, { release, tag: "v2", images: { api: "v3" } })).toEqual({ web: "v2", api: "v3" });
        expect(chosenImages(services, {})).toEqual({});
    });

    it("plans a new tag as a change that needs no review, and shows the file's image beside it", () => {
        const retag = withDeployedImages(
            [image("ghcr.io/acme/web")],
            new Map([["web", running("ghcr.io/acme/web:old", "ghcr.io/acme/web")]]),
            { web: "abc123" },
        )[0];
        expect(planService(retag, running("ghcr.io/acme/web:old", "ghcr.io/acme/web"), "stack-1")).toEqual({
            service: "web",
            action: "update",
            changes: ["image: ghcr.io/acme/web:old → ghcr.io/acme/web:abc123"],
            tagOnly: true,
            image: { file: "ghcr.io/acme/web", deploys: "ghcr.io/acme/web:abc123" },
        });
        expect(planService(image("ghcr.io/acme/api"), running("ghcr.io/acme/web:old", null), "stack-1").tagOnly).toBe(
            undefined,
        );
        const withReplicas = { ...retag, settings: { ...retag.settings, replicas: 3 } };
        expect(planService(withReplicas, running("ghcr.io/acme/web:old", null), "stack-1").tagOnly).toBe(undefined);
        expect(planService(image("ghcr.io/acme/web"), undefined, "stack-1")).toMatchObject({
            action: "create",
            changes: ["image ghcr.io/acme/web"],
            image: { file: "ghcr.io/acme/web", deploys: "ghcr.io/acme/web" },
        });
    });
});

describe("registries and images", () => {
    const image = (containerImageSource: string, patch: Partial<DesiredService> = {}) =>
        desired({ settings: { containerImageSource, containerRegistryConnectionId: null }, ...patch });
    const running = current({
        settings: {
            containerImageSource: "ghcr.io/acme/web:latest",
            containerRegistryConnectionId: null,
        } as Required<ManagedSettings>,
        imageDigest: "sha256:aaaaaaaaaaaa1111",
    });
    const resolved = (digest: string) => ({ image: { digest, exposedPorts: [] } });
    const publicImage = "public image, needs no Registry connection";

    it("names the Registry connection a service pulls with, and a change of it", () => {
        const named = image("ghcr.io/acme/web:latest", {
            registry: "GHCR acme",
            settings: { containerImageSource: "ghcr.io/acme/web:latest", containerRegistryConnectionId: "ghcr-acme" },
        });

        expect(planService(named, undefined, "stack-1").changes).toEqual(["image ghcr.io/acme/web:latest"]);
        expect(planService(named, running, "stack-1").changes).toEqual(["registry: best match → GHCR acme"]);
        expect(
            planService(image("ghcr.io/acme/web:latest"), { ...running, registry: "GHCR acme" }, "stack-1").changes,
        ).toEqual([]);
    });

    it("says for every image service which Registry connection pulls it, or that a public image needs none, and which Server checked it", () => {
        const acme = { connection: { id: "ghcr-acme", name: "GHCR acme" }, username: "octo", password: "t" };
        const named = image("ghcr.io/acme/web:latest", {
            settings: { containerImageSource: "ghcr.io/acme/web:latest", containerRegistryConnectionId: "ghcr-acme" },
        });
        const bestMatch = image("ghcr.io/acme/web:latest");
        const digest = "sha256:aaaaaaaaaaaa1111";
        const note = (service: DesiredService, check: Parameters<typeof withImageCheck>[3]) =>
            withImageCheck(planService(service, running, "stack-1"), service, running, check).pull;

        expect(note(named, { pull: acme, ...resolved(digest) })).toBe("pulled with Registry connection GHCR acme");
        expect(note(bestMatch, { pull: acme, ...resolved(digest) })).toBe(
            "pulled with Registry connection GHCR acme (best match)",
        );
        expect(note(image("nginx:1.29"), resolved(digest))).toBe("public image, needs no Registry connection");
        expect(note(bestMatch, { pull: acme, ...resolved(digest), server: "edge-1" })).toBe(
            "pulled with Registry connection GHCR acme (best match); checked from Server edge-1",
        );
        const created = withImageCheck(planService(bestMatch, undefined, "stack-1"), bestMatch, undefined, {
            pull: acme,
            ...resolved(digest),
        });
        expect(created).toMatchObject({
            action: "create",
            changes: ["image ghcr.io/acme/web:latest"],
            pull: "pulled with Registry connection GHCR acme (best match)",
        });
    });

    it("deploys the same tag again when it names a new digest", () => {
        const plan = planService(image("ghcr.io/acme/web:latest"), running, "stack-1");

        expect(plan.action).toBe("unchanged");
        expect(
            withImageCheck(plan, image("ghcr.io/acme/web:latest"), running, resolved("sha256:aaaaaaaaaaaa1111")),
        ).toEqual({ ...plan, pull: publicImage });
        expect(
            withImageCheck(plan, image("ghcr.io/acme/web:latest"), running, resolved("sha256:bbbbbbbbbbbb2222")),
        ).toEqual({
            service: "web",
            action: "update",
            changes: ["image ghcr.io/acme/web:latest has a new digest: aaaaaaaaaaaa → bbbbbbbbbbbb"],
            pull: publicImage,
        });
    });

    it("leaves a new tag, a new service and a service never pinned to their own changes", () => {
        const retag = planService(image("ghcr.io/acme/web:2"), running, "stack-1");
        const created = planService(image("ghcr.io/acme/web:2"), undefined, "stack-1");
        const unpinned = { ...running, imageDigest: null };

        expect(withImageCheck(retag, image("ghcr.io/acme/web:2"), running, resolved("sha256:new")).changes).toEqual([
            "image: ghcr.io/acme/web:latest → ghcr.io/acme/web:2",
        ]);
        expect(withImageCheck(created, image("ghcr.io/acme/web:2"), undefined, resolved("sha256:new"))).toEqual({
            ...created,
            pull: publicImage,
        });
        const plan = planService(image("ghcr.io/acme/web:latest"), unpinned, "stack-1");
        expect(withImageCheck(plan, image("ghcr.io/acme/web:latest"), unpinned, resolved("sha256:new"))).toEqual({
            ...plan,
            pull: publicImage,
        });
        expect(withImageCheck(plan, image("ghcr.io/acme/web:latest"), unpinned, undefined)).toBe(plan);
    });

    it("blocks an image no Server could pull, and one whose registry Fastploy cannot reach", () => {
        const plan = planService(image("ghcr.io/acme/web:latest"), running, "stack-1");
        const blocked = { service: "web", action: "blocked" as const, changes: [], reason: "kept" };

        expect(
            withImageCheck(plan, image("ghcr.io/acme/web:latest"), running, {
                problem: "unauthorized",
                message: "Fastploy can't pull it.",
            }),
        ).toEqual({ service: "web", action: "blocked", changes: [], reason: "Fastploy can't pull it." });
        expect(
            withImageCheck(plan, image("ghcr.io/acme/web:latest"), running, {
                problem: "unreachable",
                message: "Fastploy couldn't reach it.",
            }),
        ).toEqual({ service: "web", action: "blocked", changes: [], reason: "Fastploy couldn't reach it." });
        expect(withImageCheck(blocked, image("x"), running, { problem: "not_found", message: "gone" })).toBe(blocked);
    });
});

describe("planCheck", () => {
    const base = {
        status: "READY" as const,
        issues: [],
        services: [],
        missingSecrets: [],
        secretSource: "fastploy" as const,
    };

    it("passes a plan without changes and summarizes one with changes", () => {
        expect(planCheck(base, "Production", true)).toEqual({
            conclusion: "success",
            title: "No changes to Production",
            summary: "Nothing to change.",
        });
        const changed = planCheck(
            {
                ...base,
                services: [
                    { service: "web", action: "update", changes: ["replicas: 1 → 2", "cmd a|b"] },
                    {
                        service: "db",
                        action: "unchanged",
                        changes: [],
                        pull: "pulled without a Registry connection",
                        warning: "Fastploy couldn't reach it.",
                    },
                ],
            },
            "Production",
            true,
        );
        expect(changed.conclusion).toBe("success");
        expect(changed.title).toBe("Changes 1 service in Production");
        expect(changed.summary).toContain("| web | Changes | replicas: 1 → 2; cmd a\\|b |");
        expect(changed.summary).toContain(
            "| db | Unchanged | pulled without a Registry connection; Fastploy couldn't reach it. |",
        );
        expect(changed.summary).toMatch(/\n\nMerging applies this plan to Production\.$/);
        const manual = planCheck(
            { ...base, services: [{ service: "web", action: "create", changes: [] }] },
            "Production",
            false,
        );
        expect(manual.summary).toContain(
            "Merging plans this for Production; it applies once someone applies the plan in Fastploy.",
        );
    });

    it("fails invalid and blocked plans, and is neutral while secrets are missing", () => {
        const invalid = planCheck(
            {
                ...base,
                status: "INVALID",
                issues: [
                    { message: "Unknown key: prot.", path: "services.web", line: 4 },
                    { message: "x", path: "" },
                ],
            },
            "Staging",
            true,
        );
        expect(invalid).toMatchObject({ conclusion: "failure", title: "fastploy.yaml has problems" });
        expect(invalid.summary).toBe("- Line 4: Unknown key: prot.\n- File: x");
        expect(
            planCheck(
                { ...base, services: [{ service: "db", action: "blocked", changes: [], reason: "no" }] },
                "Staging",
                true,
            ),
        ).toMatchObject({
            conclusion: "failure",
            title: "1 blocked change",
            summary: expect.stringContaining("it waits until someone reviews it in Fastploy."),
        });
        const secrets = planCheck(
            {
                ...base,
                secretSource: "vault",
                services: [
                    { service: "a", action: "create", changes: [] },
                    { service: "b", action: "create", changes: [] },
                ],
                missingSecrets: [{ service: "a", names: ["K", "L"] }],
            },
            "Staging",
            true,
        );
        expect(secrets).toMatchObject({ conclusion: "neutral", title: "Changes 2 services in Staging" });
        expect(secrets.summary).toContain("Secrets without a value in Zeeli Vault:\n- a: K, L");
        expect(secrets.summary).toContain("Merging plans this for Staging; it waits until its secrets are set.");
    });
});

describe("runningCommit", () => {
    const planned = "b".repeat(40);
    const earlier = "a".repeat(40);

    it("keeps a service on the commit its latest Deployment built and applied", () => {
        expect(runningCommit({ status: "APPLIED", gitCommitHash: earlier }, false, planned)).toBe(earlier);
    });

    it("builds a service that never deployed, did not apply, changed since, or runs no known or the planned commit", () => {
        expect(runningCommit(undefined, false, planned)).toBeUndefined();
        expect(runningCommit({ status: "ERROR", gitCommitHash: earlier }, false, planned)).toBeUndefined();
        expect(runningCommit({ status: "BUILDING", gitCommitHash: earlier }, false, planned)).toBeUndefined();
        expect(runningCommit({ status: "APPLIED", gitCommitHash: earlier }, true, planned)).toBeUndefined();
        expect(runningCommit({ status: "APPLIED", gitCommitHash: null }, false, planned)).toBeUndefined();
        expect(runningCommit({ status: "APPLIED", gitCommitHash: planned }, false, planned)).toBeUndefined();
    });
});
