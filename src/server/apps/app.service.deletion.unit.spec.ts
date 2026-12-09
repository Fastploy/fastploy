import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    project: vi.fn(),
    sharedConsumers: vi.fn(),
    deleteRow: vi.fn(),
    jobs: vi.fn(),
    cloudflare: vi.fn(),
    builds: vi.fn(),
    signal: vi.fn(),
    registry: vi.fn(),
    appLogs: vi.fn(),
    deploymentLogs: vi.fn(),
    tempKey: vi.fn(),
    rm: vi.fn(),
    retireSchedules: vi.fn(),
    transaction: vi.fn(),
}));

vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            project: { findUniqueOrThrow: mocks.project },
            appVolume: { findMany: mocks.sharedConsumers },
            app: { delete: mocks.deleteRow },
            backupPolicy: { updateMany: mocks.retireSchedules },
            $transaction: mocks.transaction,
        },
    },
}));
vi.mock("../deployments/app-deployment.service", () => ({
    default: {
        cancelPending: vi.fn(async (_id: string, operation: () => Promise<unknown>) => operation()),
        withMutableApp: vi.fn(async (_id: string, operation: () => Promise<unknown>) => operation()),
    },
}));
vi.mock("../domains/cloudflare-domain.service", () => ({ default: { sync: mocks.cloudflare } }));
vi.mock("../runtime/task.service", () => ({ default: { cancelAllForApp: mocks.jobs } }));
vi.mock("../builds/build.service", () => ({ default: { cancelAllBuildsOfApp: mocks.builds } }));
vi.mock("../compute/security-policy.service", () => ({ signalCompute: mocks.signal }));
vi.mock("../builds/registry.service", () => ({ default: { purgeAppImages: mocks.registry } }));
vi.mock("./app-logs.service", () => ({ default: { deleteAllLogsForApp: mocks.appLogs } }));
vi.mock("../deployments/deployment-logs.service", () => ({
    default: { deleteAllForApp: mocks.deploymentLogs },
    dlog: vi.fn(),
}));
vi.mock("./app-git-ssh-key.service", () => ({ default: { cleanupTempKeyFile: mocks.tempKey } }));
vi.mock("node:fs/promises", async (importOriginal) => ({
    ...(await importOriginal<typeof import("node:fs/promises")>()),
    rm: mocks.rm,
}));

import appDeploymentService from "../deployments/app-deployment.service";
import appService from "./app.service";

const stored = { id: "app-1", projectId: "project-1", environmentId: "environment-1" };
const extended = {
    ...stored,
    appVolumes: [
        { id: "volume-1", serverId: "server-1" },
        { id: "volume-2", serverId: "server-1" },
        { id: "volume-3", serverId: null },
    ],
    domains: [{ domainId: "domain-1" }, { domainId: "domain-1" }, { domainId: null }],
    environment: { computeId: "compute-1" },
};

describe("AppService deletion", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(appService, "getByIdOrUndefined").mockResolvedValue(stored as never);
        vi.spyOn(appService, "getExtendedById").mockResolvedValue(extended as never);
        mocks.project.mockResolvedValue({ organizationId: "org-1" });
        mocks.sharedConsumers.mockResolvedValue([]);
        mocks.retireSchedules.mockReturnValueOnce("mark-deleted").mockReturnValueOnce("detach");
    });

    it("stops what runs of the App, deletes its rows, then wakes its Compute's Servers and syncs its Domains", async () => {
        await appService.deleteById(stored.id);

        expect(mocks.jobs).toHaveBeenCalledWith("app-1");
        expect(mocks.builds).toHaveBeenCalledWith("app-1");
        expect(mocks.registry).toHaveBeenCalledWith("compute-1", "app-1");
        expect(mocks.appLogs).toHaveBeenCalledWith("app-1");
        expect(mocks.deploymentLogs).toHaveBeenCalledWith("app-1");
        expect(mocks.tempKey).toHaveBeenCalledWith("app-1");
        expect(mocks.jobs).toHaveBeenCalledBefore(mocks.deleteRow);
        expect(mocks.deleteRow).toHaveBeenCalledWith({ where: { id: "app-1" } });
        expect(mocks.signal.mock.calls).toEqual([["compute-1"]]);
        expect(mocks.deleteRow).toHaveBeenCalledBefore(mocks.signal);
        expect(mocks.cloudflare.mock.calls).toEqual([["domain-1"]]);
        expect(mocks.deleteRow).toHaveBeenCalledBefore(mocks.cloudflare);
    });

    it("keeps every Backup schedule of the App, its Volumes' too, as deleted ones detached from it", async () => {
        await appService.deleteById(stored.id);

        const schedules = { OR: [{ appId: "app-1" }, { volume: { appId: "app-1" } }] };
        expect(mocks.retireSchedules).toHaveBeenNthCalledWith(1, {
            where: { ...schedules, deletedAt: null },
            data: { deletedAt: expect.any(Date), enabled: false },
        });
        expect(mocks.retireSchedules).toHaveBeenNthCalledWith(2, {
            where: schedules,
            data: { appId: null, volumeId: null, environmentId: null, enabled: false },
        });
        expect(mocks.transaction).toHaveBeenCalledWith(["mark-deleted", "detach"]);
        expect(mocks.transaction).toHaveBeenCalledBefore(mocks.deleteRow);
    });

    it("blocks deletion while another App consumes an owned shared volume", async () => {
        mocks.sharedConsumers.mockResolvedValue([{ app: { name: "API" } }]);

        await expect(appService.deleteById(stored.id)).rejects.toThrow("storage shared with API");

        expect(mocks.jobs).not.toHaveBeenCalled();
        expect(mocks.deleteRow).not.toHaveBeenCalled();
        expect(appDeploymentService.cancelPending).not.toHaveBeenCalled();
    });

    it("keeps the DB row when any cleanup phase fails", async () => {
        mocks.builds.mockRejectedValue(new Error("the build queue is unreachable"));

        await expect(appService.deleteById(stored.id)).rejects.toThrow("the build queue is unreachable");

        expect(mocks.deleteRow).not.toHaveBeenCalled();
    });
});
