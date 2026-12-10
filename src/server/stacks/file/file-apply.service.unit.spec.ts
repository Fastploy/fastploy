const mocks = vi.hoisted(() => ({
    recordAccess: vi.fn(),
    db: {
        appPort: { findMany: vi.fn() },
        appPublicPort: { findMany: vi.fn() },
        appDomain: { findMany: vi.fn(), updateMany: vi.fn() },
        appVolume: { findMany: vi.fn() },
        appCronJob: { findMany: vi.fn() },
        objectStorageConnection: { findMany: vi.fn() },
        backupPolicy: { findFirst: vi.fn(), findMany: vi.fn(), count: vi.fn() },
        stackMember: { upsert: vi.fn(), findMany: vi.fn(), delete: vi.fn() },
    },
    saveApp: vi.fn(),
    savePort: vi.fn(),
    deletePort: vi.fn(),
    saveExposure: vi.fn(),
    deleteExposure: vi.fn(),
    saveVolume: vi.fn(),
    setFileBasicAuth: vi.fn(),
    template: vi.fn(),
    setValues: vi.fn(),
    backup: vi.fn(),
    backupDelete: vi.fn(),
    backupEnabled: vi.fn(),
    backUpNewApps: vi.fn(),
    saveAppDomain: vi.fn(),
    removeAppDomain: vi.fn(),
    builtIn: vi.fn(),
    saveJob: vi.fn(),
    deleteJob: vi.fn(),
    deleteApp: vi.fn(),
    publishNet: vi.fn(),
    execution: vi.fn(),
    install: vi.fn(),
    enableAtNextDeploy: vi.fn(),
    prepareRole: vi.fn(),
    reconcilePooler: vi.fn(),
    applyPublic: vi.fn(),
    setPublicState: vi.fn(),
}));
vi.mock("../../adapters/db.client", () => ({ default: { client: mocks.db } }));
vi.mock("../../apps/app.service", () => ({
    default: {
        save: mocks.saveApp,
        savePort: mocks.savePort,
        deletePortById: mocks.deletePort,
        savePublicPort: mocks.saveExposure,
        deletePublicPortById: mocks.deleteExposure,
        saveVolume: mocks.saveVolume,
        setFileBasicAuth: mocks.setFileBasicAuth,
        getExtendedForExecution: mocks.execution,
        recordAccessChanges: mocks.recordAccess,
    },
}));
vi.mock("../../apps/postgres-extension.service", () => ({
    default: { install: mocks.install, enableAtNextDeploy: mocks.enableAtNextDeploy },
}));
vi.mock("../../apps/connection-pooler.service", () => ({
    default: { prepareDatabase: mocks.prepareRole, reconcile: mocks.reconcilePooler },
}));
vi.mock("../../apps/public-database.service", () => ({
    default: { apply: mocks.applyPublic, setPublicState: mocks.setPublicState },
}));
vi.mock("../../apps/app-template.service", () => ({ default: { createAppFromTemplate: mocks.template } }));
vi.mock("../../apps/app-variables.service", () => ({ default: { setValues: mocks.setValues } }));
vi.mock("../../apps/app-deletion.service", () => ({ default: { deleteById: mocks.deleteApp } }));
vi.mock("../../backups/backup-policy.service", () => ({
    default: {
        save: mocks.backup,
        setEnabled: mocks.backupEnabled,
        delete: mocks.backupDelete,
        backUpNewApps: mocks.backUpNewApps,
    },
}));
vi.mock("../../domains/app-domain.service", () => ({
    default: { save: mocks.saveAppDomain, remove: mocks.removeAppDomain, assignGeneratedDomain: mocks.builtIn },
}));
vi.mock("../../jobs/app-job.service", () => ({ default: { save: mocks.saveJob, delete: mocks.deleteJob } }));
vi.mock("../../runtime/net-config.service", () => ({ default: { publishForEnvironment: mocks.publishNet } }));

import { EnvVarUtils } from "../../utils/env-var.utils";
import fileApplyService from "./file-apply.service";
import type { DesiredService } from "./file-desired-state.utils";
import type { CurrentService } from "./file-plan.utils";

const FROM_FILE = { source: "stack" };
const stack = {
    id: "stack-1",
    name: "shop",
    organizationId: "org",
    projectId: "project",
    environmentId: "env",
    previewSourceStackId: null,
};
const service = (patch: Partial<DesiredService> = {}): DesiredService => ({
    name: "web",
    appType: "APP",
    settings: {},
    env: {},
    secrets: [],
    dependsOn: [],
    ...patch,
});
const existing = (patch: Partial<CurrentService> = {}) =>
    new Map([
        [
            "web",
            { appId: "app-web", name: "web", appType: "APP", variables: { MODE: "dev" }, ...patch } as CurrentService,
        ],
    ]);

beforeEach(() => {
    vi.clearAllMocks();
    for (const table of Object.values(mocks.db))
        for (const method of Object.values(table)) method.mockResolvedValue([]);
    mocks.db.backupPolicy.findFirst.mockResolvedValue(null);
    mocks.db.backupPolicy.count.mockResolvedValue(0);
    mocks.saveApp.mockResolvedValue({ id: "app-new" });
});

describe("fileApplyService", () => {
    it("creates a database from its template first, then an App with its settings and variables", async () => {
        mocks.template.mockResolvedValue(["app-db"]);
        const applied = await fileApplyService.apply(
            stack,
            [
                service({ settings: { replicas: 2 }, env: { A: "1" }, ports: [{ port: 3000, protocol: "TCP" }] }),
                service({
                    name: "db",
                    appType: "POSTGRES",
                    engine: "postgres",
                    settings: { cpuLimit: 500 },
                    env: { EXTRA: "x" },
                    dataVolumeSize: 4_096,
                }),
            ],
            new Map(),
            new Set(["web", "db"]),
        );
        expect(mocks.template.mock.calls[0][2].templates[0].appModel.name).toBe("db");
        expect(mocks.template.mock.calls[0][3]).toEqual({ dataVolumeSize: 4_096 });
        expect(mocks.template.mock.invocationCallOrder[0]).toBeLessThan(mocks.saveApp.mock.invocationCallOrder[0]);
        expect(mocks.saveApp).toHaveBeenCalledWith({ id: "app-db", cpuLimit: 500 }, false, undefined, {
            source: "stack",
        });
        expect(mocks.setValues).toHaveBeenCalledWith("app-db", { EXTRA: "x" }, "app", FROM_FILE);
        expect(mocks.saveApp).toHaveBeenCalledWith(
            {
                name: "web",
                projectId: "project",
                environmentId: "env",
                appType: "APP",
                replicas: 2,
                variables: { A: "1" },
            },
            false,
            undefined,
            { source: "stack" },
        );
        expect(mocks.savePort).toHaveBeenCalledWith(
            { appId: "app-new", port: 3000, protocol: "TCP" },
            undefined,
            FROM_FILE,
        );
        expect(applied.appIds).toEqual(
            new Map([
                ["db", "app-db"],
                ["web", "app-new"],
            ]),
        );
        expect(mocks.db.stackMember.upsert).toHaveBeenCalledWith(
            expect.objectContaining({
                create: expect.objectContaining({
                    serviceName: "web",
                    managedFields: '["replicas","env.A","appPorts"]',
                }),
                update: expect.objectContaining({ overriddenFields: "[]" }),
            }),
        );
    });

    it("refuses an engine without a template", async () => {
        await expect(
            fileApplyService.apply(
                stack,
                [service({ appType: "ORACLE", engine: "oracle" as never })],
                new Map(),
                new Set(),
            ),
        ).rejects.toThrow("Fastploy has no template for oracle.");
    });

    it("only records unchanged services, and changes the others through the dashboard's services", async () => {
        await fileApplyService.apply(
            stack,
            [service({ settings: { replicas: 3 }, env: { MODE: "dev" } })],
            existing(),
            new Set(),
        );
        expect(mocks.saveApp).not.toHaveBeenCalled();
        expect(mocks.db.stackMember.upsert).toHaveBeenCalled();

        await fileApplyService.apply(
            stack,
            [service({ settings: { replicas: 3 }, env: { MODE: "prod" } })],
            existing(),
            new Set(["web"]),
        );
        expect(mocks.saveApp).toHaveBeenCalledWith({ id: "app-web", replicas: 3 }, false, undefined, {
            source: "stack",
        });
        expect(mocks.recordAccess).toHaveBeenCalledWith(
            "app-web",
            existing().get("web")?.settings,
            { type: "SYSTEM" },
            "fastploy.yaml",
        );
        expect(mocks.setValues).toHaveBeenCalledWith("app-web", { MODE: "prod" }, "app", FROM_FILE);
    });

    it("adds and removes ports, moving a removed port's App domains to the service's TCP port", async () => {
        mocks.db.appPort.findMany.mockResolvedValue([
            { id: "p80", port: 80, protocol: "TCP" },
            { id: "p81", port: 81, protocol: "TCP" },
            { id: "p3000", port: 3000, protocol: "TCP" },
        ]);
        mocks.db.appDomain.findMany.mockResolvedValueOnce([{ port: 81 }]);
        await fileApplyService.apply(
            stack,
            [
                service({
                    ports: [
                        { port: 3000, protocol: "TCP" },
                        { port: 53, protocol: "UDP" },
                    ],
                }),
            ],
            existing(),
            new Set(["web"]),
        );
        expect(mocks.savePort).toHaveBeenCalledExactlyOnceWith(
            { appId: "app-web", port: 53, protocol: "UDP" },
            undefined,
            FROM_FILE,
        );
        expect(mocks.db.appDomain.updateMany).toHaveBeenCalledExactlyOnceWith({
            where: { appId: "app-web", port: { in: [81] } },
            data: { port: 3000 },
        });
        expect(mocks.deletePort.mock.calls).toEqual([
            ["p80", FROM_FILE],
            ["p81", FROM_FILE],
        ]);
    });

    it("creates, updates and deletes public ports by number and protocol, freeing them before another service takes one", async () => {
        const stored = (id: string, appId: string, publicPort: number, protocol: string, port = publicPort) => ({
            id,
            appId,
            port,
            publicPort,
            protocol,
            keepClientAddress: false,
        });
        mocks.db.appPublicPort.findMany.mockImplementation(async ({ where }) =>
            [
                stored("web-tcp", "app-web", 30882, "TCP"),
                stored("web-udp", "app-web", 30882, "UDP", 7882),
                stored("web-old", "app-web", 30900, "TCP"),
                stored("api-relay", "app-api", 30443, "UDP"),
            ].filter(
                ({ appId, id }) =>
                    appId === where.appId && !mocks.deleteExposure.mock.calls.some(([gone]) => gone === id),
            ),
        );
        const current = new Map([
            ...existing(),
            ["api", { appId: "app-api", name: "api", appType: "APP", variables: {} } as CurrentService],
        ]);
        const udp = (publicPort: number, port = publicPort) =>
            ({ port, publicPort, protocol: "UDP", keepClientAddress: true }) as const;
        await fileApplyService.apply(
            stack,
            [
                // web keeps 30882/tcp, points 30882/udp at the port it is published on, drops 30900, takes 30443/udp.
                service({
                    exposures: [
                        { port: 30882, publicPort: 30882, protocol: "TCP", keepClientAddress: false },
                        udp(30882),
                        udp(30443),
                    ],
                }),
                service({ name: "api", exposures: [] }),
            ],
            current,
            new Set(["web", "api"]),
        );
        expect(mocks.deleteExposure.mock.calls).toEqual([
            ["web-old", FROM_FILE],
            ["api-relay", FROM_FILE],
        ]);
        expect(mocks.saveExposure.mock.calls).toEqual([
            [{ ...udp(30882), appId: "app-web", id: "web-udp" }, undefined, FROM_FILE],
            [{ ...udp(30443), appId: "app-web" }, undefined, FROM_FILE],
        ]);
        expect(Math.max(...mocks.deleteExposure.mock.invocationCallOrder)).toBeLessThan(
            Math.min(...mocks.saveExposure.mock.invocationCallOrder),
        );
        expect(JSON.parse(mocks.db.stackMember.upsert.mock.calls[0][0].create.managedFields)).toContain("publicPorts");
    });

    it("leaves the dashboard's public ports alone without expose", async () => {
        await fileApplyService.apply(stack, [service()], existing(), new Set(["web"]));
        expect(mocks.db.appPublicPort.findMany).not.toHaveBeenCalled();
        expect(JSON.parse(mocks.db.stackMember.upsert.mock.calls[0][0].create.managedFields)).not.toContain(
            "publicPorts",
        );
    });

    it("keeps a port an App domain uses when the service has no TCP port to move it to", async () => {
        mocks.db.appPort.findMany.mockResolvedValue([{ id: "p81", port: 81, protocol: "TCP" }]);
        mocks.db.appDomain.findMany.mockResolvedValueOnce([{ port: 81 }]);
        await fileApplyService.apply(
            stack,
            [service({ ports: [{ port: 53, protocol: "UDP" }] })],
            existing(),
            new Set(["web"]),
        );
        expect(mocks.db.appDomain.updateMany).not.toHaveBeenCalled();
        expect(mocks.deletePort).not.toHaveBeenCalled();
    });

    it("adds and removes App domains on the Organization's domains, keeps built-in ones, and assigns one when wanted", async () => {
        mocks.db.appDomain.findMany.mockResolvedValue([
            { id: "r-old", hostname: "old.test", pathPrefix: "/", port: 3000, domainId: "d" },
            { id: "r-keep", hostname: "keep.test", pathPrefix: "/", port: 3000, domainId: "d" },
            { id: "r-built-in", hostname: "web.fastploy.app", pathPrefix: "/", port: 3000, domainId: null },
        ]);
        await fileApplyService.apply(
            stack,
            [
                service({
                    domains: [
                        { hostname: "keep.test", pathPrefix: "/", port: 3000 },
                        { hostname: "new.test", pathPrefix: "/", port: 3000 },
                    ],
                }),
            ],
            existing(),
            new Set(["web"]),
        );
        expect(mocks.saveAppDomain).toHaveBeenCalledExactlyOnceWith(
            "org",
            { appId: "app-web", hostname: "new.test", pathPrefix: "/", port: 3000 },
            FROM_FILE,
        );
        expect(mocks.removeAppDomain).toHaveBeenCalledExactlyOnceWith("r-old", FROM_FILE);
        expect(mocks.builtIn).not.toHaveBeenCalled();

        mocks.db.appDomain.findMany.mockResolvedValue([]);
        await fileApplyService.apply(stack, [service({ generatedDomain: "assign" })], existing(), new Set(["web"]));
        expect(mocks.builtIn).toHaveBeenCalledWith("org", "app-web", "shop");
    });

    it("moves an existing App domain to the port the file now gives it, keeping the App domain and its settings", async () => {
        const ports = [
            { id: "p3000", port: 3000, protocol: "TCP" },
            { id: "p9000", port: 9000, protocol: "TCP" },
        ];
        mocks.db.appPort.findMany.mockResolvedValue(ports);
        mocks.db.appDomain.findMany.mockResolvedValue([
            { id: "r-web", hostname: "web.example.test", pathPrefix: "/", port: 3000, domainId: "d" },
        ]);
        await fileApplyService.apply(
            stack,
            [
                service({
                    ports: [
                        { port: 9000, protocol: "TCP" },
                        { port: 3000, protocol: "TCP" },
                    ],
                    domains: [{ hostname: "web.example.test", pathPrefix: "/", port: 9000 }],
                }),
            ],
            existing(),
            new Set(["web"]),
        );
        // Saving the App domain by its id changes its port only; its Cloudflare proxy and status stay.
        expect(mocks.saveAppDomain).toHaveBeenCalledExactlyOnceWith(
            "org",
            { id: "r-web", appId: "app-web", hostname: "web.example.test", pathPrefix: "/", port: 9000 },
            FROM_FILE,
        );
        expect(mocks.removeAppDomain).not.toHaveBeenCalled();
        expect(mocks.savePort).not.toHaveBeenCalled();
        expect(mocks.deletePort).not.toHaveBeenCalled();
    });

    it("removes generated domains for public: false and keeps them, and App domains, otherwise", async () => {
        mocks.db.appDomain.findMany.mockResolvedValue([
            { id: "r-domain", hostname: "shop.example.com", pathPrefix: "/", port: 3000, domainId: "d" },
            { id: "r-built-in", hostname: "shop-web.acme.fastploy.app", pathPrefix: "/", port: 3000, domainId: null },
        ]);
        await fileApplyService.apply(stack, [service({ generatedDomain: "remove" })], existing(), new Set(["web"]));
        expect(mocks.removeAppDomain).toHaveBeenCalledExactlyOnceWith("r-built-in", FROM_FILE);

        mocks.removeAppDomain.mockClear();
        const listed = { hostname: "shop-web.acme.fastploy.app", pathPrefix: "/", port: 3000 };
        await fileApplyService.apply(
            stack,
            [service({ generatedDomain: "remove", domains: [listed] })],
            existing(),
            new Set(["web"]),
        );
        expect(mocks.removeAppDomain).toHaveBeenCalledExactlyOnceWith("r-domain", FROM_FILE);

        mocks.removeAppDomain.mockClear();
        await fileApplyService.apply(stack, [service()], existing(), new Set(["web"]));
        await fileApplyService.apply(stack, [service({ generatedDomain: "assign" })], existing(), new Set(["web"]));
        expect(mocks.removeAppDomain).not.toHaveBeenCalled();
        expect(mocks.builtIn).not.toHaveBeenCalled();
    });

    it("gives an Environment Preview's services their Preview variables before anything deploys", async () => {
        mocks.db.stackMember.findMany.mockImplementation(async ({ where }: { where: { stackId: string } }) => {
            if (where.stackId === "stack-prod")
                return [
                    {
                        serviceName: "web",
                        app: {
                            encryptedPreviewVariables: EnvVarUtils.encrypt({
                                STRIPE_KEY: "sk_test_preview",
                                API_URL: "https://preview.example.com",
                                LOG_LEVEL: "debug",
                            }),
                        },
                    },
                    { serviceName: "worker", app: { encryptedPreviewVariables: null } },
                ];
            if (where.stackId === "stack-pr-12" && !("serviceName" in where))
                return [
                    {
                        serviceName: "web",
                        appId: "app-new",
                        managedFields: JSON.stringify(["replicas", "env.API_URL"]),
                        app: { encryptedVariables: EnvVarUtils.encrypt({ LOG_LEVEL: "debug" }) },
                    },
                ];
            return [];
        });
        const preview = { ...stack, id: "stack-pr-12", previewSourceStackId: "stack-prod" };
        await fileApplyService.apply(
            preview,
            [service({ env: { API_URL: "https://file.example" } })],
            new Map(),
            new Set(["web"]),
        );

        expect(mocks.setValues).toHaveBeenCalledExactlyOnceWith("app-new", { STRIPE_KEY: "sk_test_preview" });
        // After the service was recorded, so a new one is among the services that get them.
        expect(mocks.db.stackMember.upsert.mock.invocationCallOrder[0]).toBeLessThan(
            mocks.setValues.mock.invocationCallOrder[0],
        );

        vi.clearAllMocks();
        await fileApplyService.apply(stack, [service()], existing(), new Set(["web"]));
        expect(mocks.setValues).not.toHaveBeenCalled();
        expect(mocks.db.stackMember.findMany).toHaveBeenCalledOnce();
    });

    it("saves protection and replaces the credentials with the file's, unless they already match", async () => {
        const preview = { username: "preview", secret: "PREVIEW_PASSWORD" };
        const password = service({ settings: { protection: "PASSWORD" }, passwordProtection: preview });
        await fileApplyService.apply(stack, [password], existing({ basicAuths: [] }), new Set(["web"]));
        expect(mocks.saveApp).toHaveBeenCalledWith({ id: "app-web", protection: "PASSWORD" }, false, undefined, {
            source: "stack",
        });
        expect(mocks.setFileBasicAuth).toHaveBeenCalledWith("app-web", "preview", "PREVIEW_PASSWORD");
        expect(mocks.db.stackMember.upsert).toHaveBeenCalledWith(
            expect.objectContaining({ create: expect.objectContaining({ managedFields: '["protection"]' }) }),
        );

        vi.clearAllMocks();
        const kept = [{ username: "preview", passwordVariable: "PREVIEW_PASSWORD" }];
        await fileApplyService.apply(stack, [password], existing({ basicAuths: kept }), new Set(["web"]));
        expect(mocks.setFileBasicAuth).not.toHaveBeenCalled();
        await fileApplyService.apply(
            stack,
            [service({ settings: { protection: "TEAM" } })],
            existing({ basicAuths: kept }),
            new Set(["web"]),
        );
        expect(mocks.setFileBasicAuth).not.toHaveBeenCalled();
        expect(mocks.saveApp).toHaveBeenLastCalledWith({ id: "app-web", protection: "TEAM" }, false, undefined, {
            source: "stack",
        });
        await fileApplyService.apply(stack, [password], new Map(), new Set(["web"]));
        expect(mocks.setFileBasicAuth).toHaveBeenCalledWith("app-new", "preview", "PREVIEW_PASSWORD");
    });

    it("grows Volumes and a database's data Volume, and adds new ones", async () => {
        mocks.db.appVolume.findMany.mockResolvedValue([
            { id: "v1", containerMountPath: "/data", size: 1_024 },
            { id: "v2", containerMountPath: "/big", size: 9_000 },
        ]);
        await fileApplyService.apply(
            stack,
            [
                service({
                    dataVolumeSize: 2_048,
                    volumes: [
                        { containerMountPath: "/big", size: 100, sharedAccess: false },
                        { containerMountPath: "/new", size: 10, sharedAccess: false },
                    ],
                }),
            ],
            existing(),
            new Set(["web"]),
        );
        expect(mocks.saveVolume.mock.calls).toEqual([
            [{ id: "v1", containerMountPath: "/data", size: 2_048 }, undefined, FROM_FILE],
            [
                {
                    appId: "app-web",
                    containerMountPath: "/new",
                    size: 10,
                    sharedAccess: false,
                    readOnly: false,
                    shareWithOtherApps: false,
                },
                undefined,
                FROM_FILE,
            ],
        ]);
    });

    it("gives new and changed services their default Backups once they are members of the Stack", async () => {
        mocks.db.stackMember.upsert.mockImplementation(async () => {
            expect(mocks.backUpNewApps).not.toHaveBeenCalled();
        });
        await fileApplyService.apply(
            stack,
            [service(), service({ name: "worker" }), service({ name: "api" })],
            new Map([
                ...existing(),
                ["api", { appId: "app-api", name: "api", appType: "APP", variables: {} } as CurrentService],
            ]),
            new Set(["web"]),
        );
        expect(mocks.backUpNewApps).toHaveBeenCalledExactlyOnceWith("org", ["app-web", "app-new"]);
    });

    it("saves the file's cron jobs by name and deletes the others", async () => {
        mocks.db.appCronJob.findMany.mockResolvedValue([
            { id: "j1", name: "nightly" },
            { id: "j2", name: "old" },
        ]);
        const job = { schedule: "0 6 * * *", command: "x", timeoutMinutes: 60, enabled: true };
        await fileApplyService.apply(
            stack,
            [
                service({
                    cronJobs: [
                        { name: "nightly", ...job },
                        { name: "hourly", ...job },
                    ],
                }),
            ],
            existing(),
            new Set(["web"]),
        );
        expect(mocks.saveJob.mock.calls).toEqual([
            ["app-web", { name: "nightly", ...job, id: "j1" }, FROM_FILE],
            ["app-web", { name: "hourly", ...job }, FROM_FILE],
        ]);
        expect(mocks.deleteJob).toHaveBeenCalledExactlyOnceWith("app-web", "j2", FROM_FILE);
    });

    it("stops on a cron job it cannot save", async () => {
        mocks.db.appCronJob.findMany.mockResolvedValue([]);
        mocks.saveJob.mockRejectedValueOnce(new Error("database down"));
        const job = { schedule: "0 6 * * *", command: "x", timeoutMinutes: 60, enabled: true };
        await expect(
            fileApplyService.apply(
                stack,
                [service({ cronJobs: [{ name: "nightly", ...job }] })],
                existing(),
                new Set(["web"]),
            ),
        ).rejects.toThrow("database down");
    });

    it("moves backups with a new schedule, deleting the old one only once the new one is saved", async () => {
        const db = (backup: DesiredService["backup"]) => service({ name: "web", appType: "POSTGRES", backup });
        mocks.db.objectStorageConnection.findMany.mockResolvedValue([
            { id: "managed", name: "Fastploy Backups" },
            { id: "own", name: "r2" },
        ]);
        mocks.db.backupPolicy.findFirst.mockResolvedValue({
            id: "old",
            kind: "POSTGRES_PHYSICAL",
            storageConnectionId: "managed",
        });
        await fileApplyService.apply(
            stack,
            [db({ schedule: "0 * * * *", retentionDays: 7, storage: "r2", continuous: true })],
            existing({ appType: "POSTGRES" }),
            new Set(["web"]),
        );
        expect(mocks.backup).toHaveBeenCalledWith(
            "org",
            expect.objectContaining({ storageConnectionId: "own", kind: "POSTGRES_PHYSICAL", schedule: "0 * * * *" }),
        );
        expect(mocks.backup.mock.calls[0][1]).not.toHaveProperty("id");
        expect(mocks.backupDelete).toHaveBeenCalledWith("org", "old");
        expect(mocks.backup).toHaveBeenCalledBefore(mocks.backupDelete);
        expect(mocks.db.backupPolicy.findFirst).toHaveBeenCalledWith(
            expect.objectContaining({ where: { appId: "app-web", deletedAt: null, kind: "POSTGRES_PHYSICAL" } }),
        );

        vi.clearAllMocks();
        mocks.backup.mockRejectedValueOnce(new Error("Continuous PostgreSQL could not start."));
        await expect(
            fileApplyService.apply(
                stack,
                [db({ schedule: "0 * * * *", retentionDays: 7, storage: "r2" })],
                existing({ appType: "POSTGRES" }),
                new Set(["web"]),
            ),
        ).rejects.toThrow("could not start");
        expect(mocks.backupDelete).not.toHaveBeenCalled();
    });

    it("keeps backups on the named or only Storage Connection, and asks for one when unclear", async () => {
        const db = (backup: DesiredService["backup"]) => service({ name: "web", appType: "POSTGRES", backup });
        mocks.db.objectStorageConnection.findMany.mockResolvedValue([{ id: "s1", name: "r2" }]);
        mocks.db.backupPolicy.findFirst.mockResolvedValue({
            id: "policy",
            kind: "POSTGRES_PHYSICAL",
            storageConnectionId: "s1",
        });
        await fileApplyService.apply(
            stack,
            [db({ schedule: "0 3 * * *", retentionDays: 14, continuous: true })],
            existing({ appType: "POSTGRES" }),
            new Set(["web"]),
        );
        expect(mocks.backup).toHaveBeenCalledWith("org", {
            id: "policy",
            appId: "app-web",
            storageConnectionId: "s1",
            name: "web backups",
            kind: "POSTGRES_PHYSICAL",
            schedule: "0 3 * * *",
            enabled: true,
            retentionMode: "TIME",
            retentionCount: undefined,
            retentionDays: 14,
        });
        expect(mocks.backupDelete).not.toHaveBeenCalled();

        mocks.db.backupPolicy.findFirst.mockResolvedValue(null);
        mocks.db.objectStorageConnection.findMany.mockResolvedValue([
            { id: "s1", name: "r2" },
            { id: "s2", name: "b2" },
        ]);
        await fileApplyService.apply(
            stack,
            [db({ schedule: "0 3 * * *", retentionCount: 7, storage: "b2" })],
            existing(),
            new Set(["web"]),
        );
        expect(mocks.backup).toHaveBeenLastCalledWith(
            "org",
            expect.objectContaining({ storageConnectionId: "s2", kind: "DATABASE_LOGICAL", retentionMode: "COUNT" }),
        );

        await expect(
            fileApplyService.apply(
                stack,
                [db({ schedule: "0 3 * * *", retentionCount: 7 })],
                existing(),
                new Set(["web"]),
            ),
        ).rejects.toThrow("Name the Storage Connection for web's backups with backup.storage.");
        await expect(
            fileApplyService.apply(
                stack,
                [db({ schedule: "0 3 * * *", retentionCount: 7, storage: "s3" })],
                existing(),
                new Set(["web"]),
            ),
        ).rejects.toThrow("No Storage Connection is named s3.");
    });

    it("puts new backups on the default storage, leaves existing ones where they are, and turns them off", async () => {
        const db = (backup: DesiredService["backup"]) => service({ name: "web", appType: "POSTGRES", backup });
        mocks.db.objectStorageConnection.findMany.mockResolvedValue([
            { id: "fastploy", name: "Fastploy Backups" },
            { id: "own", name: "r2" },
        ]);
        mocks.db.backupPolicy.findFirst.mockResolvedValue(null);
        await fileApplyService.apply(
            stack,
            [db({ schedule: "0 3 * * *", retentionCount: 7, defaultStorage: "Fastploy Backups" })],
            existing(),
            new Set(["web"]),
        );
        expect(mocks.backup).toHaveBeenLastCalledWith(
            "org",
            expect.objectContaining({ storageConnectionId: "fastploy" }),
        );

        mocks.db.backupPolicy.findFirst.mockResolvedValue({
            id: "policy",
            kind: "DATABASE_LOGICAL",
            storageConnectionId: "own",
        });
        await fileApplyService.apply(
            stack,
            [db({ schedule: "0 3 * * *", retentionCount: 7, defaultStorage: "Fastploy Backups" })],
            existing(),
            new Set(["web"]),
        );
        expect(mocks.backup).toHaveBeenLastCalledWith("org", expect.objectContaining({ storageConnectionId: "own" }));

        mocks.backup.mockClear();
        mocks.db.backupPolicy.count.mockResolvedValue(1);
        await fileApplyService.apply(
            stack,
            [db({ schedule: "0 3 * * *", retentionCount: 7, defaultStorage: "Fastploy Backups", byDefault: true })],
            existing(),
            new Set(["web"]),
        );
        expect(mocks.backup).not.toHaveBeenCalled();
        mocks.db.backupPolicy.findFirst.mockResolvedValue(null);
        mocks.db.backupPolicy.count.mockResolvedValue(0);
        await fileApplyService.apply(
            stack,
            [db({ schedule: "0 3 * * *", retentionCount: 7, defaultStorage: "Fastploy Backups", byDefault: true })],
            existing(),
            new Set(["web"]),
        );
        expect(mocks.backup).toHaveBeenLastCalledWith(
            "org",
            expect.objectContaining({ storageConnectionId: "fastploy", retentionCount: 7 }),
        );

        mocks.db.backupPolicy.findMany.mockResolvedValue([{ id: "daily" }, { id: "continuous" }]);
        await fileApplyService.apply(stack, [db(false)], existing(), new Set(["web"]));
        expect(mocks.backupEnabled).toHaveBeenCalledWith("org", "daily", false);
        expect(mocks.backupEnabled).toHaveBeenCalledWith("org", "continuous", false);
    });

    it("records the extensions the file lists, so the next plan compares with them", async () => {
        await fileApplyService.apply(
            stack,
            [service({ name: "db", appType: "POSTGRES", extensions: ["postgis", "vector"] })],
            new Map(),
            new Set(["db"]),
        );
        expect(JSON.parse(mocks.db.stackMember.upsert.mock.calls[0][0].update.managedFields)).toEqual([
            "extensions.postgis",
            "extensions.vector",
        ]);
        expect(mocks.enableAtNextDeploy).toHaveBeenCalledWith(expect.any(String), ["postgis", "vector"]);
    });

    it("records public access with the database and locks the dashboard's switch, only when the file says", async () => {
        const cache = new Map([
            ["cache", { appId: "app-cache", name: "cache", appType: "REDIS", variables: {} } as CurrentService],
        ]);
        await fileApplyService.apply(
            stack,
            [service({ name: "cache", appType: "REDIS", publicAccess: true })],
            cache,
            new Set(["cache"]),
        );
        expect(mocks.setPublicState).toHaveBeenCalledWith("app-cache", true);
        expect(JSON.parse(mocks.db.stackMember.upsert.mock.calls[0][0].update.managedFields)).toEqual(["publicAccess"]);

        vi.clearAllMocks();
        await fileApplyService.apply(stack, [service({ name: "cache", appType: "REDIS" })], cache, new Set(["cache"]));
        expect(mocks.setPublicState).not.toHaveBeenCalled();
    });

    it("creates a running PostgreSQL database's extensions and pooler role, and leaves other Apps alone", async () => {
        const postgres = { id: "app-db", appType: "POSTGRES", connectionPooling: true };
        mocks.execution.mockResolvedValue(postgres);
        await fileApplyService.prepareDatabase("app-db", ["postgis", "vector"]);
        expect(mocks.execution).toHaveBeenCalledWith("app-db");
        expect(mocks.install.mock.calls).toEqual([
            ["app-db", "postgis"],
            ["app-db", "vector"],
        ]);
        expect(mocks.prepareRole).toHaveBeenCalledWith(postgres);
        expect(mocks.applyPublic).toHaveBeenCalledWith(postgres);

        vi.clearAllMocks();
        mocks.execution.mockResolvedValue({ ...postgres, connectionPooling: false });
        await fileApplyService.prepareDatabase("app-db", []);
        expect(mocks.prepareRole).not.toHaveBeenCalled();
        expect(mocks.applyPublic).toHaveBeenCalledOnce();

        vi.clearAllMocks();
        const redis = { id: "app-cache", appType: "REDIS", connectionPooling: false };
        mocks.execution.mockResolvedValue(redis);
        await fileApplyService.prepareDatabase("app-cache", []);
        expect(mocks.install).not.toHaveBeenCalled();
        expect(mocks.applyPublic).toHaveBeenCalledWith(redis);

        vi.clearAllMocks();
        mocks.execution.mockResolvedValue({ id: "app-web", appType: "APP" });
        await fileApplyService.prepareDatabase("app-web", ["vector"]);
        expect(mocks.install).not.toHaveBeenCalled();
        expect(mocks.applyPublic).not.toHaveBeenCalled();
    });

    it("releases orphans from the Stack and deletes only those named", async () => {
        mocks.db.stackMember.findMany.mockResolvedValue([
            { id: "m1", serviceName: "worker", appId: "app-worker" },
            { id: "m2", serviceName: "old-db", appId: "app-old-db" },
        ]);
        await fileApplyService.apply(stack, [service()], existing(), new Set(), ["old-db"]);
        expect(mocks.db.stackMember.findMany).toHaveBeenCalledWith({
            where: { stackId: "stack-1", serviceName: { notIn: ["web"] } },
        });
        expect(mocks.db.stackMember.delete.mock.calls).toEqual([[{ where: { id: "m1" } }], [{ where: { id: "m2" } }]]);
        expect(mocks.deleteApp).toHaveBeenCalledExactlyOnceWith("app-old-db", { allowStackManaged: true });
        expect(mocks.publishNet).toHaveBeenCalledExactlyOnceWith("env");
    });
});
