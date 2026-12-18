import { createTestApp } from "@/__tests__/app-test.utils";

const mocks = vi.hoisted(() => ({
    findApps: vi.fn(),
    findApp: vi.fn(),
    findDeployment: vi.fn(),
    snapshots: vi.fn(),
    decode: vi.fn(),
    save: vi.fn(),
    savePort: vi.fn(),
    deletePort: vi.fn(),
    deleteExposure: vi.fn(),
    deleteVolume: vi.fn(),
    saveFileMount: vi.fn(),
    deleteFileMount: vi.fn(),
    setValues: vi.fn(),
    saveVault: vi.fn(),
    runningRollouts: vi.fn(),
}));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            app: { findMany: mocks.findApps, findFirst: mocks.findApp },
            appDeployment: { findFirst: mocks.findDeployment },
        },
    },
}));
vi.mock("../runtime/rollout.service", () => ({ default: { runningRollouts: mocks.runningRollouts } }));
vi.mock("../deployments/app-deployment.service", () => ({ decodeComparableSnapshot: mocks.decode }));
vi.mock("./app.service", () => ({
    default: {
        getSnapshotsForEnvironment: mocks.snapshots,
        save: mocks.save,
        savePort: mocks.savePort,
        deletePortById: mocks.deletePort,
        deletePublicPortById: mocks.deleteExposure,
        deleteVolumeById: mocks.deleteVolume,
        saveFileMount: mocks.saveFileMount,
        deleteFileMountById: mocks.deleteFileMount,
    },
}));
vi.mock("./app-variables.service", () => ({
    default: { setValues: mocks.setValues, saveVaultSelection: mocks.saveVault },
}));

import service from "./staged-changes.service";

const now = new Date(0);
const snapshots = (...apps: unknown[]) => ({ snapshots: apps, problems: new Map() });
const running = createTestApp({
    cpuLimit: 500,
    replicas: 1,
    variables: { API_URL: "https://old", OLD: "1" },
    vaultSelection: "ALL",
    vaultKeys: [],
    appPorts: [{ id: "p80", appId: "demo-app", port: 80, protocol: "TCP", createdAt: now, updatedAt: now }],
    appFileMounts: [
        { id: "f1", appId: "demo-app", containerMountPath: "/a", content: "a", createdAt: now, updatedAt: now },
    ],
});
const saved = {
    ...running,
    cpuLimit: 1000,
    replicas: 2,
    variables: { API_URL: "https://new" },
    vaultSelection: "NONE",
    appPorts: [{ id: "p3000", appId: "demo-app", port: 3000, protocol: "TCP", createdAt: now, updatedAt: now }],
    publicPorts: [
        {
            id: "e1",
            appId: "demo-app",
            computeId: "compute-1",
            port: 3000,
            publicPort: 30000,
            protocol: "TCP",
            createdAt: now,
            updatedAt: now,
        },
    ],
    appVolumes: [
        {
            id: "v1",
            appId: "demo-app",
            containerMountPath: "/data",
            size: 1024,
            sharedAccess: false,
            shareWithOtherApps: false,
            sharedVolumeId: null,
            stackVolumeName: null,
            readOnly: false,
            createdAt: now,
            updatedAt: now,
        },
    ],
    appFileMounts: [
        { id: "f2", appId: "demo-app", containerMountPath: "/b", content: "b", createdAt: now, updatedAt: now },
    ],
};

beforeEach(() => {
    vi.clearAllMocks();
    mocks.findApps.mockResolvedValue([{ id: "demo-app" }]);
    mocks.findApp.mockResolvedValue({ environmentId: "env-1" });
    mocks.snapshots.mockResolvedValue(snapshots(saved));
    mocks.findDeployment.mockResolvedValue({ encryptedApp: "v1:snapshot" });
    mocks.decode.mockReturnValue(running);
    mocks.runningRollouts.mockResolvedValue(new Map());
});

const rolloutRuns = (deploymentId: string) =>
    mocks.runningRollouts.mockResolvedValue(
        new Map([["demo-app", { id: "rollout-1", appId: "demo-app", deploymentId }]]),
    );

describe("list", () => {
    it("compares each App the Organization owns with the Deployment it runs", async () => {
        const changes = await service.list("org-1", "env-1", ["demo-app", "elsewhere"]);
        expect(mocks.findApps).toHaveBeenCalledWith({
            where: {
                id: { in: ["demo-app", "elsewhere"] },
                environmentId: "env-1",
                deletionStatus: null,
                project: { organizationId: "org-1" },
            },
            select: { id: true, vaultDigest: true },
        });
        expect(mocks.snapshots).toHaveBeenCalledWith("env-1", ["demo-app"]);
        expect(mocks.findDeployment).toHaveBeenCalledWith({
            where: { appId: "demo-app", status: { in: ["APPLIED", "DEPLOYING"] }, errorMessage: null },
            orderBy: { sequence: "desc" },
            select: { encryptedApp: true, status: true, vaultDigest: true },
        });
        expect(mocks.decode).toHaveBeenCalledWith("v1:snapshot");
        expect(changes["demo-app"].map(({ key }) => key)).toEqual([
            "setting:replicas",
            "setting:cpuLimit",
            "vault",
            "variable:API_URL",
            "variable:OLD",
            "port:3000/TCP",
            "port:80/TCP",
            "volume:v1",
            "file:f2",
            "file:f1",
        ]);
    });

    it("lists Vault values that changed since the running Deployment read them, which only a deploy brings", async () => {
        mocks.snapshots.mockResolvedValue(snapshots(running));
        mocks.findApps.mockResolvedValue([{ id: "demo-app", vaultDigest: "digest-2" }]);
        mocks.findDeployment.mockResolvedValue({
            encryptedApp: "v1:snapshot",
            status: "APPLIED",
            vaultDigest: "digest-1",
        });
        const vaultValues = {
            key: "vault:values",
            label: "Zeeli Vault values",
            kind: "changed",
            discardable: false,
            destructive: false,
        };
        await expect(service.list("org-1", "env-1", ["demo-app"])).resolves.toEqual({ "demo-app": [vaultValues] });
        await expect(service.discard("org-1", "demo-app", ["vault:values"])).rejects.toThrow("can't be put back here");

        mocks.findDeployment.mockResolvedValue({
            encryptedApp: "v1:snapshot",
            status: "APPLIED",
            vaultDigest: "digest-2",
        });
        await expect(service.list("org-1", "env-1", ["demo-app"])).resolves.toEqual({ "demo-app": [] });
    });

    it("lists nothing for an App that never ran, and nothing at all for Apps it cannot see", async () => {
        mocks.findDeployment.mockResolvedValue(null);
        await expect(service.list("org-1", "env-1", ["demo-app"])).resolves.toEqual({ "demo-app": [] });
        mocks.findApps.mockResolvedValue([]);
        await expect(service.list("org-1", "env-1", ["demo-app"])).resolves.toEqual({});
        expect(mocks.snapshots).toHaveBeenCalledTimes(1);
    });
});

describe("the running Deployment", () => {
    const superseded = { ...running, cpuLimit: 750, variables: { API_URL: "https://b" } };

    it("is the one its rollout runs, even when the records say a newer request superseded it", async () => {
        // B rolled out after C reserved the App and superseded it; C then failed its build.
        rolloutRuns("dep-b");
        mocks.findDeployment.mockImplementation(async ({ where }: { where: { id?: string } }) =>
            where.id === "dep-b" ? { encryptedApp: "v1:b" } : { encryptedApp: "v1:a" },
        );
        mocks.decode.mockImplementation((encrypted: string) => (encrypted === "v1:b" ? superseded : running));
        mocks.snapshots.mockResolvedValueOnce(snapshots(saved)).mockResolvedValueOnce(snapshots(superseded));

        await service.discard("org-1", "demo-app", ["setting:cpuLimit", "variable:API_URL"]);

        expect(mocks.runningRollouts).toHaveBeenCalledWith(["demo-app"]);
        expect(mocks.findDeployment).toHaveBeenCalledWith({
            where: { id: "dep-b", appId: "demo-app", errorMessage: null },
            select: { encryptedApp: true, status: true, vaultDigest: true },
        });
        expect(mocks.decode).not.toHaveBeenCalledWith("v1:a");
        expect(mocks.save).toHaveBeenCalledWith({ id: "demo-app", cpuLimit: 750 });
        expect(mocks.setValues).toHaveBeenCalledWith("demo-app", { API_URL: "https://b" });
    });

    it("falls back to the records when the App's rollout failed or there is none", async () => {
        rolloutRuns("dep-failed");
        mocks.findDeployment.mockImplementation(async ({ where }: { where: { id?: string } }) =>
            where.id ? null : { encryptedApp: "v1:snapshot" },
        );
        await service.list("org-1", "env-1", ["demo-app"]);
        expect(mocks.findDeployment).toHaveBeenLastCalledWith({
            where: { appId: "demo-app", status: { in: ["APPLIED", "DEPLOYING"] }, errorMessage: null },
            orderBy: { sequence: "desc" },
            select: { encryptedApp: true, status: true, vaultDigest: true },
        });
        expect(mocks.decode).toHaveBeenCalledWith("v1:snapshot");

        mocks.runningRollouts.mockResolvedValue(new Map());
        mocks.findDeployment.mockClear();
        await service.list("org-1", "env-1", ["demo-app"]);
        expect(mocks.findDeployment).toHaveBeenCalledOnce();
    });
});

describe("discard", () => {
    it("puts every change back through the services that save it by hand", async () => {
        mocks.snapshots.mockResolvedValueOnce(snapshots(saved)).mockResolvedValueOnce(snapshots(running));

        await expect(service.discard("org-1", "demo-app")).resolves.toEqual([]);

        expect(mocks.save).toHaveBeenCalledWith({ id: "demo-app", replicas: 1, cpuLimit: 500 });
        expect(mocks.setValues).toHaveBeenCalledWith("demo-app", { API_URL: "https://old", OLD: "1" });
        expect(mocks.saveVault).toHaveBeenCalledWith("demo-app", {
            vaultSelection: "ALL",
            vaultKeys: [],
        });
        expect(mocks.deletePort).toHaveBeenCalledWith("p3000");
        expect(mocks.savePort).toHaveBeenCalledWith({ appId: "demo-app", port: 80, protocol: "TCP" });
        expect(mocks.deleteExposure).not.toHaveBeenCalled();
        expect(mocks.deleteVolume).toHaveBeenCalledWith("v1");
        expect(mocks.deleteFileMount).toHaveBeenCalledWith("f2");
        expect(mocks.saveFileMount).toHaveBeenCalledWith({
            id: undefined,
            appId: "demo-app",
            containerMountPath: "/a",
            content: "a",
        });
    });

    it("discards only the chosen change and returns what is still pending", async () => {
        const remaining = await service.discard("org-1", "demo-app", ["variable:OLD"]);

        expect(mocks.setValues).toHaveBeenCalledWith("demo-app", { OLD: "1" });
        expect(mocks.save).not.toHaveBeenCalled();
        expect(mocks.deleteVolume).not.toHaveBeenCalled();
        expect(remaining.map(({ key }) => key)).toContain("variable:OLD");
    });

    it("refuses a change that is gone or can't be put back, and an App of another Organization", async () => {
        await expect(service.discard("org-1", "demo-app", ["variable:NOPE"])).rejects.toThrow(
            "Can't discard variable:NOPE",
        );
        mocks.findApp.mockResolvedValue(null);
        await expect(service.discard("org-2", "demo-app")).rejects.toThrow("App not found.");
        expect(mocks.findApp).toHaveBeenLastCalledWith({
            where: { id: "demo-app", deletionStatus: null, project: { organizationId: "org-2" } },
            select: { environmentId: true },
        });
        expect(mocks.setValues).not.toHaveBeenCalled();
    });
});
