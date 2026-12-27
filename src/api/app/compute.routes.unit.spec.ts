const mocks = vi.hoisted(() => ({
    resolve: vi.fn(),
    computes: vi.fn(),
    create: vi.fn(),
    projects: vi.fn(),
    serverInfo: vi.fn(),
    serverCount: vi.fn(),
    resources: vi.fn(),
    setServerRole: vi.fn(),
    issueSetupCode: vi.fn(),
    install: vi.fn(),
    publishEntrances: vi.fn(),
    lifecycleNodes: vi.fn(),
    shortestRoom: vi.fn(),
    decommission: {
        deleteByIdForOrganization: vi.fn(),
        getRemovalContext: vi.fn(),
        getState: vi.fn(),
        requestCompute: vi.fn(),
        retryCompute: vi.fn(),
        requestNode: vi.fn(),
        retryNode: vi.fn(),
        keepNode: vi.fn(),
        forgetNode: vi.fn(),
    },
    setting: { getString: vi.fn(), getNumber: vi.fn(), save: vi.fn(), delete: vi.fn() },
    deliverCredentials: vi.fn(async () => undefined),
    registryCredential: vi.fn(),
    storage: vi.fn(),
    updates: { getView: vi.fn(), saveSettings: vi.fn(), start: vi.fn() },
    audit: vi.fn(),
    volumes: vi.fn(),
    namedServer: vi.fn(),
}));
vi.mock("@/api/resolvers", () => ({ resolve: mocks.resolve }));
vi.mock("@/api/authorize", () => ({ authorize: vi.fn(), requireOperator: vi.fn() }));
vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            activityEvent: { create: vi.fn() },
            appVolume: { aggregate: mocks.volumes },
            compute: { update: vi.fn() },
            computeCredential: { findFirst: mocks.registryCredential },
            computeNode: { findFirst: mocks.namedServer },
        },
    },
}));
vi.mock("@/server/compute/compute.service", () => ({
    default: { getAllForOrganization: mocks.computes, create: mocks.create },
}));
vi.mock("@/server/runtime/placement.service", () => ({ default: { shortestRoom: mocks.shortestRoom } }));
vi.mock("@/server/projects/project.service", () => ({ default: { getAll: mocks.projects } }));
vi.mock("@/server/compute/compute-server.service", () => ({
    default: {
        getServerInfo: mocks.serverInfo,
        countServers: mocks.serverCount,
        getServerResourceUsage: mocks.resources,
        setServerRoles: mocks.setServerRole,
    },
}));
vi.mock("@/server/compute/server-enrollment.service", () => ({ default: { issueSetupCode: mocks.issueSetupCode } }));
vi.mock("@/server/compute/server-install-progress.service", () => ({ default: { installOf: mocks.install } }));
vi.mock("@/server/compute/entrance.service", () => ({ default: { publish: mocks.publishEntrances } }));
vi.mock("@/server/compute/compute-decommission.service", () => ({ default: mocks.decommission }));
vi.mock("@/server/compute/compute-node.service", () => ({ default: { getAllForCompute: mocks.lifecycleNodes } }));
vi.mock("@/server/compute/compute-setting.service", () => ({ default: mocks.setting }));
vi.mock("@/server/compute/compute-credentials.service", () => ({
    default: { deliver: mocks.deliverCredentials },
}));
vi.mock("@/server/connections/object-storage-connection.service", () => ({ default: { getAll: mocks.storage } }));
vi.mock("@/server/compute/system-update.service", () => ({ default: mocks.updates }));
vi.mock("@/server/compute/security-change.utils", () => ({ auditSecurityChange: mocks.audit }));

import { ApiNotFoundException, ServiceException } from "@/shared/model/service.exception.model";
import { appRoutesUnderTest, TEST_SESSION } from "./app-routes-test.utils";
import { computeRoutes } from "./compute.routes";

const call = appRoutesUnderTest(computeRoutes);

const compute = (overrides: Record<string, unknown> = {}) => ({
    id: "compute-1",
    name: "Production",
    status: "READY",
    entranceAddresses: ["203.0.113.10", "203.0.113.11"],
    ...overrides,
});
const server = (name: string) => ({
    name,
    connected: true,
    lost: false,
    forgettable: false,
    os: "ubuntu 26.04",
    architecture: "amd64",
    cpuMillis: 2000,
    memoryBytes: 4 * 1024 ** 3,
    ip: "203.0.113.10",
    kernelVersion: "7.0",
    containerdVersion: "2.2.0",
    runtimeHealthy: true,
    memoryOk: true,
    diskOk: true,
    pidOk: true,
    firewallOk: true,
    schedulable: true,
    roles: ["general", "ingress"],
});
const projects = [
    {
        id: "project-1",
        name: "Shop",
        environments: [{ id: "env-1", computeId: "compute-1" }],
        apps: [{ environmentId: "env-1" }, { environmentId: "env-1" }],
    },
    { id: "project-2", name: "Blog", environments: [{ id: "env-2", computeId: "other" }], apps: [] },
];
const command = "curl --proto '=https' --tlsv1.2 -fsSL https://agents.fastploy.test/install.sh | sudo sh";

let resolved = compute();
beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
    resolved = compute();
    mocks.resolve.mockImplementation(async (_identity: unknown, _contract: unknown, params: { computeId?: string }) => {
        if (params.computeId === undefined) return { rows: {}, subject: {} };
        if (params.computeId !== "compute-1") throw new ApiNotFoundException();
        return { rows: { compute: resolved }, subject: {} };
    });
    mocks.projects.mockResolvedValue(projects);
});

describe("the Compute list and adding Compute", () => {
    it("lists each Compute with its workloads, and its Servers once it is connected", async () => {
        mocks.computes.mockResolvedValue([compute(), compute({ id: "compute-2", name: "Edge", status: "CONNECTING" })]);
        mocks.serverCount.mockResolvedValue(1);
        const listed = await call("GET", "/computes");
        expect(listed.status).toBe(200);
        expect(listed.body).toEqual([
            expect.objectContaining({ id: "compute-1", serverCount: 1, environmentCount: 1, appCount: 2 }),
            expect.objectContaining({ id: "compute-2", environmentCount: 0, appCount: 0 }),
        ]);
        expect((listed.body as { serverCount?: number }[])[1]).not.toHaveProperty("serverCount");
        expect(mocks.serverCount).toHaveBeenCalledOnce();
        expect(mocks.computes).toHaveBeenCalledWith(TEST_SESSION.organizationId);
    });

    it("adds a Compute and answers its first Server's install command", async () => {
        mocks.create.mockResolvedValue(compute({ status: "CONNECTING" }));
        mocks.issueSetupCode.mockResolvedValue("FP-FIRST");
        const created = await call("POST", "/computes", { name: "Production" });
        expect(created).toEqual({
            status: 200,
            body: {
                computeId: "compute-1",
                computeName: "Production",
                installerCommand: command,
                setupCode: "FP-FIRST",
            },
        });
        expect(mocks.create).toHaveBeenCalledWith("org-1", "Production");
        expect(mocks.issueSetupCode).toHaveBeenCalledWith("compute-1", undefined);
    });

    it("refuses a Compute without a name", async () => {
        expect((await call("POST", "/computes", { name: " " })).status).toBe(422);
        expect(mocks.create).not.toHaveBeenCalled();
    });

    it("rolls back a created Compute when its setup code cannot be issued", async () => {
        const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
        mocks.create.mockResolvedValue(compute());
        mocks.issueSetupCode.mockRejectedValue(new Error("issuer down"));
        mocks.decommission.deleteByIdForOrganization.mockRejectedValue(new Error("cleanup failed"));
        expect((await call("POST", "/computes", { name: "Production" })).status).toBe(500);
        expect(mocks.decommission.deleteByIdForOrganization).toHaveBeenCalledWith("org-1", "compute-1", "Production");
        await vi.waitFor(() =>
            expect(errors).toHaveBeenCalledWith("Failed to roll back Compute creation.", expect.any(Error)),
        );
        errors.mockRestore();
    });
});

describe("adding Servers", () => {
    it("gives the install.sh command with a new setup code, for the first Server and every one after", async () => {
        mocks.issueSetupCode.mockResolvedValueOnce("FP-AAAA").mockResolvedValueOnce("FP-BBBB");
        for (const status of ["CONNECTING", "READY"]) {
            resolved = compute({ status });
            const issued = await call("POST", "/computes/compute-1/server-command", { roles: ["general"] });
            expect(issued.body).toEqual({
                computeId: "compute-1",
                installerCommand: command,
                setupCode: status === "CONNECTING" ? "FP-AAAA" : "FP-BBBB",
            });
        }
        expect(mocks.issueSetupCode).toHaveBeenCalledWith("compute-1", ["general"]);
        // A Server runs Apps or Builds, never both.
        expect((await call("POST", "/computes/compute-1/server-command", { roles: ["general", "build"] })).status).toBe(
            422,
        );
    });

    it("makes no setup code for a Compute being removed or another's", async () => {
        const roles = { roles: ["general", "ingress"] };
        resolved = compute({ status: "DECOMMISSIONING" });
        expect((await call("POST", "/computes/compute-1/server-command", roles)).status).toBe(400);
        expect((await call("POST", "/computes/elsewhere/server-command", roles)).status).toBe(404);
        expect(mocks.issueSetupCode).not.toHaveBeenCalled();
    });

    it("reads what the installer of a setup code reported, on the Organization's own Compute only", async () => {
        const install = { steps: [{ step: "preflight", state: "RUNNING", detail: null }], serverName: null };
        mocks.install.mockResolvedValue(install);
        expect(await call("POST", "/computes/compute-1/server-install", { setupCode: "FP-CODE" })).toEqual({
            status: 200,
            body: install,
        });
        expect(mocks.install).toHaveBeenCalledWith("compute-1", "FP-CODE");
        expect((await call("POST", "/computes/elsewhere/server-install", { setupCode: "FP-CODE" })).status).toBe(404);
        expect((await call("POST", "/computes/compute-1/server-install", {})).status).toBe(422);
        expect(mocks.install).toHaveBeenCalledOnce();
    });
});

describe("the Compute page", () => {
    beforeEach(() => {
        mocks.serverInfo.mockResolvedValue([server("server-1")]);
        mocks.resources.mockResolvedValue([]);
        mocks.volumes.mockResolvedValue({ _count: { _all: 3 }, _sum: { size: 15_360 } });
        mocks.shortestRoom.mockResolvedValue({ server: "server-1", apps: ["shop"] });
        mocks.lifecycleNodes.mockResolvedValue([
            { name: "old-server", status: "REMOVING", lastError: null, cleanupTask: null },
        ]);
    });

    it("answers a connected Compute's Servers, removals, addresses and workloads", async () => {
        const page = await call("GET", "/computes/compute-1");
        expect(page.status).toBe(200);
        expect(page.body).toMatchObject({
            compute: { id: "compute-1", name: "Production", status: "READY" },
            servers: [{ name: "server-1" }],
            shortestRoom: { server: "server-1", apps: ["shop"] },
            lifecycleNodes: [{ name: "old-server", attempts: 0 }],
            environmentCount: 1,
            appCount: 2,
            projects: [{ id: "project-1", name: "Shop" }],
            publicAddresses: ["203.0.113.10", "203.0.113.11"],
            volumes: { count: 3, requestedMb: 15_360 },
        });
        expect(mocks.volumes).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { sharedVolumeId: null, app: { environment: { computeId: "compute-1" } } },
            }),
        );
        expect(JSON.stringify(page.body)).not.toContain("hash");
    });

    it("shows a Compute that does not answer from what its Servers last reported, without their usage", async () => {
        resolved = compute({ status: "UNREACHABLE", entranceAddresses: [] });
        mocks.resources.mockRejectedValue(new Error("offline"));
        const page = await call("GET", "/computes/compute-1");
        expect(page.body).toMatchObject({
            servers: [{ name: "server-1", connected: true }],
            publicAddresses: [],
        });
    });

    it("reads nothing from the Servers of a Compute being removed", async () => {
        resolved = compute({ status: "DECOMMISSIONING" });
        const page = await call("GET", "/computes/compute-1");
        expect(page.body).toMatchObject({ servers: null, environmentCount: 1 });
        expect(mocks.serverInfo).not.toHaveBeenCalled();
    });

    it("answers 404 for another Organization's Compute", async () => {
        expect((await call("GET", "/computes/elsewhere")).status).toBe(404);
    });

    it("publishes the Compute's entrances after a role changes", async () => {
        const roles = (body: object) => call("POST", "/computes/compute-1/servers/roles", body);
        expect((await roles({ server: "server-2", roles: ["general"] })).status).toBe(200);
        expect(mocks.setServerRole).toHaveBeenCalledWith("compute-1", "server-2", ["general"]);
        expect(mocks.publishEntrances).toHaveBeenCalledWith("compute-1");
        expect((await roles({ server: "server-2", roles: ["gateway"] })).status).toBe(422);
        expect((await roles({ server: "server-2", roles: [] })).status).toBe(422);
        expect((await roles({ server: "server-2", roles: ["build", "general"] })).status).toBe(422);
        expect(mocks.setServerRole).toHaveBeenCalledOnce();
    });
    it("keeps a role change whose DNS could not be written yet: the entrances' minute pass writes it again", async () => {
        mocks.publishEntrances.mockRejectedValueOnce(new Error("Cloudflare DNS request failed: Authentication error"));
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const response = await call("POST", "/computes/compute-1/servers/roles", {
            server: "server-2",
            roles: ["ingress"],
        });
        expect(response.status).toBe(200);
        expect(mocks.setServerRole).toHaveBeenCalledWith("compute-1", "server-2", ["ingress"]);
        expect(error).toHaveBeenCalledWith(expect.stringContaining("compute-1"), expect.any(Error));
    });
});

describe("removing Compute and Servers", () => {
    it("reads how the Compute can be removed and how far its cleanup is", async () => {
        mocks.decommission.getRemovalContext.mockResolvedValue({
            kind: "MANAGED",
            environmentCount: 0,
        });
        const cleanup = {
            status: "RUNNING",
            totalNodes: 1,
            cleanedNodes: 0,
            failedNodes: 0,
            pendingNodes: 1,
            nodes: [],
        };
        mocks.decommission.getState.mockResolvedValue(cleanup);
        expect((await call("GET", "/computes/compute-1/removal")).body).toEqual({
            kind: "MANAGED",
            environmentCount: 0,
        });
        expect((await call("GET", "/computes/compute-1/decommission")).body).toEqual(cleanup);
        expect(mocks.decommission.getState).toHaveBeenCalledWith("org-1", "compute-1");
    });

    it("removes the Compute in the mode asked for", async () => {
        mocks.decommission.requestCompute.mockResolvedValue({ deleted: false, ignored: "value" });
        const removed = await call("POST", "/computes/compute-1/remove", {
            confirmation: "Production",
            mode: "UNINSTALL",
            eraseData: true,
        });
        expect(removed).toEqual({ status: 200, body: { deleted: false } });
        expect(mocks.decommission.requestCompute).toHaveBeenCalledWith(
            "org-1",
            "compute-1",
            "Production",
            "UNINSTALL",
            true,
        );
        const unknownMode = { confirmation: "Production", mode: "ERASE", eraseData: false };
        expect((await call("POST", "/computes/compute-1/remove", unknownMode)).status).toBe(422);
    });

    it("removes, retries, keeps and forgets the Server the body names", async () => {
        const named = { server: "worker-1" };
        await call("POST", "/computes/compute-1/servers/remove", { ...named, eraseData: false });
        await call("POST", "/computes/compute-1/servers/cleanup/retry", named);
        await call("POST", "/computes/compute-1/servers/keep", named);
        await call("POST", "/computes/compute-1/servers/forget", { ...named, confirmation: "worker-1" });
        await call("POST", "/computes/compute-1/cleanup/retry", {});
        expect(mocks.decommission.requestNode).toHaveBeenCalledWith("org-1", "compute-1", "worker-1", false);
        expect(mocks.decommission.retryNode).toHaveBeenCalledWith("org-1", "compute-1", "worker-1");
        expect(mocks.decommission.keepNode).toHaveBeenCalledWith("org-1", "compute-1", "worker-1");
        expect(mocks.decommission.forgetNode).toHaveBeenCalledWith("org-1", "compute-1", "worker-1", "worker-1");
        expect(mocks.decommission.retryCompute).toHaveBeenCalledWith("org-1", "compute-1");
    });

    it("answers why a Server cannot be forgotten, forgets nothing elsewhere, and needs the typed name", async () => {
        const refusal =
            "The Volumes of web are on worker-1. Delete that App or its Volumes first, then forget worker-1.";
        mocks.decommission.forgetNode.mockRejectedValueOnce(new ServiceException(refusal));
        const forget = (computeId: string, body: object) => call("POST", `/computes/${computeId}/servers/forget`, body);

        const refused = await forget("compute-1", { server: "worker-1", confirmation: "worker-1" });
        expect(refused.status).toBe(400);
        expect(refused.body).toMatchObject({ detail: refusal });
        expect((await forget("elsewhere", { server: "worker-1", confirmation: "worker-1" })).status).toBe(404);
        expect((await forget("compute-1", { server: "worker-1" })).status).toBe(422);
        expect(mocks.decommission.forgetNode).toHaveBeenCalledTimes(1);
    });

    it("keeps nothing on another Organization's Compute", async () => {
        expect((await call("POST", "/computes/elsewhere/servers/keep", { server: "worker-1" })).status).toBe(404);
        expect(mocks.decommission.keepNode).not.toHaveBeenCalled();
    });
});

describe("Compute settings", () => {
    it("reads the build capacity with its defaults, and saves a blank value as the default", async () => {
        mocks.setting.getNumber.mockImplementation(async (_id: string, _name: string, fallback: number) => fallback);
        mocks.setting.getString.mockResolvedValue("");
        expect((await call("GET", "/computes/compute-1/build-settings")).body).toEqual({
            memoryLimit: 6144,
            memoryReservation: 1024,
            cpuLimit: 4000,
            cpuReservation: 1000,
            buildServer: "",
        });
        const saved = await call("POST", "/computes/compute-1/build-settings", {
            memoryLimit: "8192",
            memoryReservation: "",
            cpuLimit: 4000,
            cpuReservation: 1000,
            buildServer: null,
        });
        expect(saved.status).toBe(200);
        expect(mocks.setting.save).toHaveBeenCalledWith("compute-1", expect.any(String), "8192");
        expect(mocks.setting.delete).toHaveBeenCalledWith("compute-1", expect.any(String));
        const tooSmall = { memoryLimit: 512, memoryReservation: 1024, cpuLimit: 4000, cpuReservation: 1000 };
        expect((await call("POST", "/computes/compute-1/build-settings", tooSmall)).status).toBe(422);
    });

    it("saves a Build Server only by the name of one of the Compute's Servers", async () => {
        const settings = { memoryLimit: 6144, memoryReservation: 1024, cpuLimit: 4000, cpuReservation: 1000 };
        mocks.namedServer.mockResolvedValue(null);
        const unknown = await call("POST", "/computes/compute-1/build-settings", {
            ...settings,
            buildServer: "srv-id",
        });
        expect(unknown.status).toBe(400);
        expect(JSON.stringify(unknown.body)).toContain("No Server of this Compute is named srv-id.");
        expect(mocks.setting.save).not.toHaveBeenCalledWith("compute-1", "buildServer", "srv-id");
        expect(mocks.namedServer).toHaveBeenCalledWith({
            where: { computeId: "compute-1", name: "srv-id" },
            select: { id: true },
        });

        mocks.namedServer.mockResolvedValue({ id: "server-1" });
        const named = await call("POST", "/computes/compute-1/build-settings", { ...settings, buildServer: "build-1" });
        expect(named.status).toBe(200);
        expect(mocks.setting.save).toHaveBeenCalledWith("compute-1", "buildServer", "build-1");
    });

    it("reads where images are kept, without Fastploy's own bucket, and the Server that serves them", async () => {
        mocks.setting.getString.mockResolvedValue(undefined);
        mocks.storage.mockResolvedValue([
            { id: "bucket", name: "Images", managed: false, encryptedSecretKey: "secret" },
            { id: "fastploy", name: "Fastploy Backups", managed: true },
        ]);
        mocks.registryCredential.mockResolvedValue({ server: { name: "build-1" } });
        expect((await call("GET", "/computes/compute-1/registry-storage")).body).toEqual({
            location: "fastploy-storage",
            storageConnections: [{ id: "bucket", name: "Images" }],
            servedBy: "build-1",
        });

        mocks.setting.getString.mockResolvedValue("bucket");
        mocks.registryCredential.mockResolvedValue(null);
        expect((await call("GET", "/computes/compute-1/registry-storage")).body).toMatchObject({
            location: "bucket",
            servedBy: null,
        });
    });

    it("keeps images in an own bucket or Fastploy's storage, and moves the registry there", async () => {
        mocks.storage.mockResolvedValue([
            { id: "bucket", name: "Images", managed: false },
            { id: "fastploy", name: "Fastploy Backups", managed: true },
        ]);
        expect(
            (await call("POST", "/computes/compute-1/registry-storage", { registryStorageLocation: "bucket" })).status,
        ).toBe(200);
        expect(mocks.setting.save).toHaveBeenCalledWith("compute-1", expect.any(String), "bucket");
        expect(mocks.deliverCredentials).toHaveBeenCalledWith("compute-1");

        const fastploy = { registryStorageLocation: "fastploy-storage" };
        expect((await call("POST", "/computes/compute-1/registry-storage", fastploy)).status).toBe(200);
        expect(mocks.setting.delete).toHaveBeenCalledWith("compute-1", expect.any(String));
    });

    it.each(["internal-registry-location", "fastploy", "another-organizations-bucket"])(
        "refuses to keep images in %s",
        async (registryStorageLocation) => {
            mocks.storage.mockResolvedValue([{ id: "fastploy", name: "Fastploy Backups", managed: true }]);
            const refused = await call("POST", "/computes/compute-1/registry-storage", { registryStorageLocation });
            expect(refused.status).toBe(400);
            expect(mocks.setting.save).not.toHaveBeenCalled();
            expect(mocks.deliverCredentials).not.toHaveBeenCalled();
        },
    );

    it("starts a system update and records it in Security activity", async () => {
        const started = await call("POST", "/computes/compute-1/system-updates", {
            action: "RESTART",
            serverId: "node-1",
        });
        expect(started.status).toBe(200);
        expect(mocks.updates.start).toHaveBeenCalledWith("compute-1", "RESTART", "node-1", TEST_SESSION.email);
        expect(mocks.audit).toHaveBeenCalledWith(TEST_SESSION, "compute-1", {
            action: "security.updates.start",
            summary: "Started: Restart",
            metadata: { action: "RESTART", nodeId: "node-1" },
        });
    });

    it("saves the update settings and records the change", async () => {
        const settings = {
            automaticSecurityUpdates: true,
            automaticRestarts: false,
            monthlyUpdates: false,
            restartDay: 0,
            restartHour: 3,
            timeZone: "UTC",
        };
        expect((await call("POST", "/computes/compute-1/system-updates/settings", settings)).status).toBe(200);
        expect(mocks.updates.saveSettings).toHaveBeenCalledWith("compute-1", settings);
        expect(mocks.audit).toHaveBeenCalledWith(
            TEST_SESSION,
            "compute-1",
            expect.objectContaining({ metadata: settings }),
        );
        const unknownZone = { ...settings, timeZone: "Mars/Olympus" };
        expect((await call("POST", "/computes/compute-1/system-updates/settings", unknownZone)).status).toBe(422);
    });
});
