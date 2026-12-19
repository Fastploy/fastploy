const mocks = vi.hoisted(() => ({
    keptBackups: vi.fn().mockResolvedValue(null),
    authorize: vi.fn(),
    taskFindUnique: vi.fn(),
    taskFindFirst: vi.fn(),
    taskCount: vi.fn(),
    taskUpdateMany: vi.fn(),
    taskUpdate: vi.fn(),
    taskUpsert: vi.fn(),
    nodeUpdate: vi.fn(),
    nodeDelete: vi.fn(),
    ownershipCount: vi.fn().mockResolvedValue(0),
    ownershipUpdateMany: vi.fn(),
    nodeDeleteMany: vi.fn(),
    nodeFindFirst: vi.fn(),
    nodeFindMany: vi.fn(),
    computeFindFirst: vi.fn(),
    computeFindUnique: vi.fn(),
    computeUpdate: vi.fn(),
    computeDelete: vi.fn(),
    computeDeleteMany: vi.fn(),
    decommissionFindUnique: vi.fn(),
    decommissionUpdate: vi.fn(),
    decommissionUpdateMany: vi.fn(),
    decommissionUpsert: vi.fn(),
    environmentCount: vi.fn(),
    replanMesh: vi.fn(),
    taskFindMany: vi.fn(),
    taskDeleteMany: vi.fn(),
    drainStart: vi.fn(),
    drainStop: vi.fn(),
    drainProgress: vi.fn(),
    publishEntrances: vi.fn(),
    mayLeave: vi.fn(async () => true),
    detachCloudflareDomains: vi.fn(async () => undefined),
    withLock: vi.fn(),
    assertAppsCanLeave: vi.fn(),
    setNodeStatus: vi.fn(),
    closeServerSessions: vi.fn(),
    closeComputeSessions: vi.fn(),
    volumeFindMany: vi.fn(),
    nodeCount: vi.fn(),
    unpublishCompute: vi.fn(),
    syncCloudflareCompute: vi.fn(),
}));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            $transaction: async (callback: (transaction: unknown) => Promise<unknown>) =>
                callback({
                    computeDecommission: { upsert: mocks.decommissionUpsert },
                    computeNode: { update: mocks.nodeUpdate, deleteMany: mocks.nodeDeleteMany },
                    workloadOwnership: { updateMany: mocks.ownershipUpdateMany },
                    computeNodeCleanupTask: {
                        upsert: mocks.taskUpsert,
                        update: mocks.taskUpdate,
                        updateMany: mocks.taskUpdateMany,
                        deleteMany: mocks.taskDeleteMany,
                    },
                    compute: { update: mocks.computeUpdate },
                }),
            compute: {
                findFirst: mocks.computeFindFirst,
                findUnique: mocks.computeFindUnique,
                update: mocks.computeUpdate,
                delete: mocks.computeDelete,
                deleteMany: mocks.computeDeleteMany,
            },
            environment: { count: mocks.environmentCount },
            backupPolicy: { findFirst: mocks.keptBackups },
            computeNode: {
                update: mocks.nodeUpdate,
                delete: mocks.nodeDelete,
                deleteMany: mocks.nodeDeleteMany,
                findFirst: mocks.nodeFindFirst,
                findMany: mocks.nodeFindMany,
                count: mocks.nodeCount,
            },
            appVolume: { findMany: mocks.volumeFindMany },
            workloadOwnership: { count: mocks.ownershipCount, updateMany: mocks.ownershipUpdateMany },
            computeNodeCleanupTask: {
                findUnique: mocks.taskFindUnique,
                findFirst: mocks.taskFindFirst,
                findMany: mocks.taskFindMany,
                upsert: mocks.taskUpsert,
                count: mocks.taskCount,
                updateMany: mocks.taskUpdateMany,
                update: mocks.taskUpdate,
            },
            computeDecommission: {
                findUnique: mocks.decommissionFindUnique,
                update: mocks.decommissionUpdate,
                updateMany: mocks.decommissionUpdateMany,
            },
        },
    },
}));
vi.mock("../domains/generated-domain.service", () => ({
    default: { unpublishCompute: mocks.unpublishCompute },
}));
vi.mock("../domains/cloudflare-domain.service", () => ({
    default: { detachCompute: mocks.detachCloudflareDomains, syncCompute: mocks.syncCloudflareCompute },
}));
vi.mock("../utils/database-now.utils", () => ({ databaseNow: async () => new Date() }));
vi.mock("./server-mesh.service", () => ({ default: { replan: mocks.replanMesh } }));
vi.mock("./entrance.service", () => ({ default: { publish: mocks.publishEntrances, mayLeave: mocks.mayLeave } }));
vi.mock("./compute-server.service", () => ({
    default: {
        withServerChangeLock: mocks.withLock,
        assertAppsCanLeave: mocks.assertAppsCanLeave,
        setNodeStatus: mocks.setNodeStatus,
    },
}));
vi.mock("../runtime/drain.service", () => ({
    default: { start: mocks.drainStart, stop: mocks.drainStop, progress: mocks.drainProgress },
}));
vi.mock("./agent-session.service", () => ({
    default: { closeServer: mocks.closeServerSessions, closeCompute: mocks.closeComputeSessions },
}));

import { liveChangeSignal } from "../signals/live-change.signal";
import computeDecommissionService from "./compute-decommission.service";

const lockedTransaction = {
    compute: { findFirst: mocks.computeFindFirst },
    computeNode: { update: mocks.nodeUpdate, findFirst: mocks.nodeFindFirst },
    computeNodeCleanupTask: { count: mocks.taskCount, updateMany: mocks.taskUpdateMany },
};
type Change = (lease: unknown) => Promise<unknown>;
const lease = {
    signal: new AbortController().signal,
    fenced: vi.fn((write: (tx: unknown) => unknown) => write(lockedTransaction)),
};
const holdLease = async (_computeId: string, change: Change) => change(lease);
mocks.withLock.mockImplementation(holdLease);

const node = () => ({ id: "worker-id", computeId: "compute-id", name: "worker-1" });

async function serverOf(name: string) {
    const server = await mocks.authorize(name);
    if (!server) throw new Error(`No Server ${name}.`);
    return server as ReturnType<typeof node>;
}
const leaseTask = async (name: string) => computeDecommissionService.leaseTaskFor(await serverOf(name));
const completeTask = async (
    name: string,
    taskId: string,
    phase: "UNINSTALLED" | "FINALIZED" | "FAILED",
    error?: string,
) => computeDecommissionService.completeTaskFor(await serverOf(name), taskId, phase, error);

describe("ComputeDecommissionService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.taskFindUnique.mockResolvedValue({
            id: "018f47f8-f364-7b91-bc49-26f63b5ca67d",
            status: "PENDING",
            attempts: 0,
            startedAt: null,
            leaseExpiresAt: null,
            mode: "UNINSTALL",
            eraseData: false,
        });
        mocks.taskUpdateMany.mockResolvedValue({ count: 1 });
    });

    it("leases a Server's cleanup", async () => {
        mocks.authorize.mockResolvedValue(node());

        await expect(leaseTask("credential")).resolves.toMatchObject({
            mode: "UNINSTALL",
        });
        expect(mocks.taskCount).not.toHaveBeenCalled();
    });

    it("holds cleanup, which stops the Server's proxy, until no resolver sends visitors there", async () => {
        mocks.authorize.mockResolvedValue(node());
        mocks.mayLeave.mockResolvedValueOnce(false);

        await expect(leaseTask("credential")).resolves.toBeNull();
        expect(mocks.mayLeave).toHaveBeenCalledWith(node().id, expect.any(Date));
        expect(mocks.taskUpdateMany).not.toHaveBeenCalled();
    });

    it("stops automatic retries after five failed attempts", async () => {
        mocks.authorize.mockResolvedValue(node());
        mocks.taskFindUnique.mockResolvedValue({
            id: "018f47f8-f364-7b91-bc49-26f63b5ca67d",
            status: "FAILED",
            attempts: 5,
            startedAt: new Date(),
            leaseExpiresAt: null,
            mode: "UNINSTALL",
            eraseData: false,
        });

        await expect(leaseTask("credential")).resolves.toBeNull();
        expect(mocks.taskUpdateMany).not.toHaveBeenCalled();
    });

    it("moves a successful uninstall into a durable finalize phase", async () => {
        mocks.authorize.mockResolvedValue(node());
        mocks.taskFindFirst.mockResolvedValue({
            id: "018f47f8-f364-7b91-bc49-26f63b5ca67d",
            nodeId: "worker-id",
            status: "RUNNING",
            mode: "UNINSTALL",
            attempts: 1,
        });

        await completeTask("credential", "018f47f8-f364-7b91-bc49-26f63b5ca67d", "UNINSTALLED");

        expect(mocks.taskUpdateMany).toHaveBeenCalledWith({
            where: { id: "018f47f8-f364-7b91-bc49-26f63b5ca67d", status: "RUNNING", mode: "UNINSTALL", attempts: 1 },
            data: expect.objectContaining({ mode: "FINALIZE", status: "PENDING", attempts: 0 }),
        });
        expect(mocks.nodeDelete).not.toHaveBeenCalled();
    });

    it("leaves a task that moved on since it was read alone, as a result told twice finds it", async () => {
        mocks.authorize.mockResolvedValue(node());
        for (const [mode, phase] of [
            ["UNINSTALL", "UNINSTALLED"],
            ["FINALIZE", "FINALIZED"],
            ["FINALIZE", "FAILED"],
        ] as const) {
            mocks.taskFindFirst.mockResolvedValueOnce({
                id: "task-1",
                nodeId: "worker-id",
                status: "RUNNING",
                mode,
                attempts: 1,
            });
            // Another tell of the same result moved it on, or it was leased for its next phase meanwhile.
            mocks.taskUpdateMany.mockResolvedValueOnce({ count: 0 });
            await completeTask("credential", "task-1", phase, "apt is locked");
            expect(mocks.taskUpdateMany).toHaveBeenLastCalledWith(
                expect.objectContaining({ where: { id: "task-1", status: "RUNNING", mode, attempts: 1 } }),
            );
        }
        expect(mocks.nodeUpdate).not.toHaveBeenCalled();
        expect(mocks.decommissionUpdateMany).not.toHaveBeenCalled();
    });

    it("records finalize success before asynchronous lifecycle record deletion", async () => {
        mocks.authorize.mockResolvedValue(node());
        mocks.taskFindFirst.mockResolvedValue({
            id: "018f47f8-f364-7b91-bc49-26f63b5ca67d",
            nodeId: "worker-id",
            status: "RUNNING",
            mode: "FINALIZE",
            attempts: 1,
        });
        mocks.decommissionFindUnique.mockResolvedValue(null);

        await completeTask("credential", "018f47f8-f364-7b91-bc49-26f63b5ca67d", "FINALIZED");

        expect(mocks.taskUpdateMany).toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ status: "SUCCEEDED" }) }),
        );
        expect(mocks.nodeDelete).not.toHaveBeenCalled();
    });

    it("tells the open Compute page about each step a Server Agent reports, a failure with its reason", async () => {
        mocks.authorize.mockResolvedValue(node());
        mocks.taskFindFirst.mockResolvedValue({
            id: "task-1",
            nodeId: "worker-id",
            status: "RUNNING",
            mode: "UNINSTALL",
            attempts: 1,
        });

        await completeTask("credential", "task-1", "UNINSTALLED");
        await completeTask("credential", "task-1", "FAILED", "apt is locked");

        expect(mocks.nodeUpdate).toHaveBeenCalledWith({
            where: { id: "worker-id" },
            data: { status: "ERROR", lastError: "apt is locked" },
        });
        expect(vi.mocked(liveChangeSignal.publish).mock.calls.map(([change]) => change)).toEqual([
            { topic: "compute", id: "compute-id" },
            { topic: "compute", id: "compute-id" },
        ]);
    });
});

describe("state-aware Compute removal", () => {
    const draft = {
        id: "draft",
        name: "Draft",
        status: "CONNECTING",
        nodes: [],
        registrationTokens: [],
        agentEnrolledAt: null,
        agentCredentialHash: null,
        decommission: null,
    };
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.computeFindFirst.mockResolvedValue(draft);
        mocks.environmentCount.mockResolvedValue(0);
        mocks.computeDeleteMany.mockResolvedValue({ count: 1 });
    });
    it("removes an unused setup without queuing uninstall or data erasure", async () => {
        expect(await computeDecommissionService.getRemovalContext("org", "draft")).toEqual({
            kind: "DRAFT",
            environmentCount: 0,
            backupsKeptUntil: null,
        });
        await expect(
            computeDecommissionService.requestCompute("org", "draft", "Draft", "CANCEL_SETUP", false),
        ).resolves.toEqual({ deleted: true });
        expect(mocks.taskUpsert).not.toHaveBeenCalled();
        expect(mocks.computeDeleteMany).toHaveBeenCalledWith({ where: { id: "draft", organizationId: "org" } });
        expect(mocks.closeComputeSessions).toHaveBeenCalledWith("draft");
        expect(mocks.closeComputeSessions.mock.invocationCallOrder[0]).toBeLessThan(
            mocks.computeDeleteMany.mock.invocationCallOrder[0] ?? 0,
        );
    });
    it("requires manual cleanup when setup has been used but no lifecycle agent is registered", async () => {
        mocks.computeFindFirst.mockResolvedValue({ ...draft, registrationTokens: [{ id: "used-code" }] });
        expect((await computeDecommissionService.getRemovalContext("org", "draft")).kind).toBe("UNMANAGED");
        await expect(
            computeDecommissionService.requestCompute("org", "draft", "Draft", "CANCEL_SETUP", false),
        ).rejects.toThrow("Setup moved on");
        expect(mocks.detachCloudflareDomains).not.toHaveBeenCalled();
    });
    it("does not mistake an offline registered Compute for an empty setup", async () => {
        mocks.computeFindFirst.mockResolvedValue({ ...draft, status: "UNREACHABLE", agentEnrolledAt: new Date() });
        expect((await computeDecommissionService.getRemovalContext("org", "draft")).kind).toBe("UNMANAGED");
    });
    it("rechecks environment usage before removing a setup", async () => {
        mocks.environmentCount.mockResolvedValue(1);
        await expect(
            computeDecommissionService.requestCompute("org", "draft", "Draft", "CANCEL_SETUP", false),
        ).rejects.toThrow("Environments");
        expect(mocks.computeDeleteMany).not.toHaveBeenCalled();
    });
    it("keeps a Compute while Backups of databases deleted from it are still restorable", async () => {
        mocks.keptBackups.mockResolvedValueOnce({ deletedAt: new Date("2026-09-27T10:00:00Z") });
        await expect(
            computeDecommissionService.requestCompute("org", "draft", "Draft", "CANCEL_SETUP", false),
        ).rejects.toThrow("stay restorable until 4 Oct 2026.");
        mocks.keptBackups.mockResolvedValueOnce({ deletedAt: new Date("2026-09-27T10:00:00Z") });
        await expect(computeDecommissionService.getRemovalContext("org", "draft")).resolves.toMatchObject({
            backupsKeptUntil: "2026-10-04T10:00:00.000Z",
        });
        expect(mocks.keptBackups).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({ organizationId: "org", computeId: "draft", kind: { not: "VOLUME" } }),
            }),
        );
        expect(mocks.computeDeleteMany).not.toHaveBeenCalled();
    });
    it("does not restart already-running cleanup tasks on duplicate submission", async () => {
        mocks.computeFindFirst.mockResolvedValue({
            ...draft,
            nodes: [{ id: "server" }],
            decommission: { status: "RUNNING" },
        });
        await expect(
            computeDecommissionService.requestCompute("org", "draft", "Draft", "UNINSTALL", true),
        ).resolves.toEqual({ deleted: false });
        expect(mocks.taskUpsert).not.toHaveBeenCalled();
    });
    it("rejects a mistyped confirmation name", async () => {
        await expect(
            computeDecommissionService.requestCompute("org", "draft", "draft", "UNINSTALL", false),
        ).rejects.toThrow("Enter the Compute name exactly");
        expect(mocks.environmentCount).not.toHaveBeenCalled();
    });
    it("forgets a managed Compute without queuing cleanup", async () => {
        mocks.computeFindFirst.mockResolvedValue({ ...draft, nodes: [{ id: "server" }] });
        await expect(
            computeDecommissionService.requestCompute("org", "draft", "Draft", "FORGET", false),
        ).resolves.toEqual({ deleted: true });
        expect(mocks.detachCloudflareDomains).toHaveBeenCalledWith("draft");
        expect(mocks.taskUpsert).not.toHaveBeenCalled();
        expect(mocks.closeComputeSessions).toHaveBeenCalledWith("draft");
    });
    it("finalizes a partial decommission once every Server was cleaned", async () => {
        mocks.computeFindFirst.mockResolvedValue({
            ...draft,
            nodes: [{ id: "server", cleanupTask: { status: "SUCCEEDED" } }],
            decommission: { status: "PARTIAL" },
        });
        mocks.computeFindUnique.mockResolvedValue({ organizationId: "org" });
        await expect(
            computeDecommissionService.requestCompute("org", "draft", "Draft", "UNINSTALL", false),
        ).resolves.toEqual({ deleted: true });
        expect(mocks.computeDelete).toHaveBeenCalledWith({ where: { id: "draft" } });
        expect(mocks.closeComputeSessions).toHaveBeenCalledWith("draft");
        expect(mocks.closeComputeSessions.mock.invocationCallOrder[0]).toBeLessThan(
            mocks.computeDelete.mock.invocationCallOrder[0] ?? 0,
        );
    });
    it("keeps a partial decommission running while a Server cleanup has not succeeded", async () => {
        mocks.computeFindFirst.mockResolvedValue({
            ...draft,
            nodes: [{ id: "server", cleanupTask: { status: "FAILED" } }],
            decommission: { status: "PARTIAL" },
        });
        await expect(
            computeDecommissionService.requestCompute("org", "draft", "Draft", "UNINSTALL", false),
        ).resolves.toEqual({ deleted: false });
        expect(mocks.computeDelete).not.toHaveBeenCalled();
        expect(mocks.taskUpsert).not.toHaveBeenCalled();
    });
    it("requires manual cleanup when no lifecycle agent is registered", async () => {
        mocks.computeFindFirst.mockResolvedValue({ ...draft, status: "READY", decommission: { status: "SUCCEEDED" } });
        await expect(
            computeDecommissionService.requestCompute("org", "draft", "Draft", "UNINSTALL", false),
        ).rejects.toThrow("These Servers can't be reached");
    });
    it("queues uninstall on every Server and marks the Compute as decommissioning", async () => {
        mocks.computeFindFirst.mockResolvedValue({ ...draft, nodes: [{ id: "server-1" }, { id: "server-2" }] });
        await expect(
            computeDecommissionService.requestCompute("org", "draft", "Draft", "UNINSTALL", true),
        ).resolves.toEqual({ deleted: false });
        expect(mocks.decommissionUpsert).toHaveBeenCalledWith({
            where: { computeId: "draft" },
            create: { computeId: "draft", mode: "UNINSTALL", eraseData: true, status: "RUNNING" },
            update: { mode: "UNINSTALL", eraseData: true, status: "RUNNING", completedAt: null, lastError: null },
        });
        expect(mocks.taskUpsert).toHaveBeenCalledTimes(2);
        expect(mocks.taskUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                create: { nodeId: "server-2", mode: "UNINSTALL", eraseData: true, status: "PENDING" },
            }),
        );
        expect(mocks.computeUpdate).toHaveBeenCalledWith({
            where: { id: "draft" },
            data: { status: "DECOMMISSIONING" },
        });
    });
    it("reports a removed Compute as fully decommissioned", async () => {
        mocks.computeFindFirst.mockResolvedValue(null);
        await expect(computeDecommissionService.getState("org", "gone")).resolves.toEqual({
            status: "SUCCEEDED",
            totalNodes: 0,
            cleanedNodes: 0,
            failedNodes: 0,
            pendingNodes: 0,
            lastError: null,
            nodes: [],
        });
    });
    it("summarizes Server cleanup progress", async () => {
        mocks.computeFindFirst.mockResolvedValue({
            decommission: { status: "PARTIAL", lastError: "One or more Servers could not be cleaned." },
            nodes: [
                {
                    name: "a",
                    status: "CLEANED",
                    lastError: null,
                    cleanupTask: { status: "SUCCEEDED", mode: "FINALIZE", attempts: 1, lastError: null },
                },
                {
                    name: "b",
                    status: "ERROR",
                    lastError: "node error",
                    cleanupTask: { status: "FAILED", mode: "UNINSTALL", attempts: 5, lastError: "task error" },
                },
                {
                    name: "c",
                    status: "DECOMMISSIONING",
                    lastError: null,
                    cleanupTask: { status: "PENDING", mode: "UNINSTALL", attempts: 0, lastError: null },
                },
                {
                    name: "d",
                    status: "DECOMMISSIONING",
                    lastError: null,
                    cleanupTask: { status: "RUNNING", mode: "UNINSTALL", attempts: 2, lastError: null },
                },
                { name: "e", status: "OFFLINE", lastError: "offline", cleanupTask: null },
            ],
        });
        await expect(computeDecommissionService.getState("org", "compute")).resolves.toEqual({
            status: "PARTIAL",
            totalNodes: 4,
            cleanedNodes: 1,
            failedNodes: 1,
            pendingNodes: 2,
            lastError: "One or more Servers could not be cleaned.",
            nodes: [
                { name: "a", status: "CLEANED", phase: "FINALIZE", attempts: 1, lastError: null, silent: false },
                { name: "b", status: "ERROR", phase: "UNINSTALL", attempts: 5, lastError: "task error", silent: false },
                {
                    name: "c",
                    status: "DECOMMISSIONING",
                    phase: "UNINSTALL",
                    attempts: 0,
                    lastError: null,
                    silent: true,
                },
                {
                    name: "d",
                    status: "DECOMMISSIONING",
                    phase: "UNINSTALL",
                    attempts: 2,
                    lastError: null,
                    silent: false,
                },
                { name: "e", status: "OFFLINE", phase: undefined, attempts: 0, lastError: "offline", silent: false },
            ],
        });
    });
    it("counts a waiting Server as silent only once its lifecycle Agent stops checking in", async () => {
        const waiting = (lastSeenAt: Date | null) => ({
            name: "c",
            status: "DECOMMISSIONING",
            lastError: null,
            lastSeenAt,
            cleanupTask: { status: "PENDING", mode: "UNINSTALL", attempts: 0, lastError: null },
        });
        mocks.computeFindFirst.mockResolvedValue({
            decommission: { status: "RUNNING", lastError: null },
            nodes: [waiting(new Date()), waiting(new Date(Date.now() - 3 * 60 * 1000))],
        });
        const state = await computeDecommissionService.getState("org", "compute");
        expect(state.nodes.map(({ silent }) => silent)).toEqual([false, true]);
    });

    it("reports no decommission for a Compute that is not being removed", async () => {
        mocks.computeFindFirst.mockResolvedValue({ decommission: null, nodes: [] });
        await expect(computeDecommissionService.getState("org", "compute")).resolves.toMatchObject({
            status: "NONE",
            lastError: undefined,
        });
    });
});

describe("Server removal", () => {
    const worker = {
        id: "worker-id",
        name: "worker-1",
        status: "ACTIVE",
        cleanupTask: null as { status: string } | null,
    };
    const computeWith = (server: typeof worker) => ({ id: "compute-id", nodes: [server] });

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.computeFindFirst.mockResolvedValue(computeWith(worker));
        mocks.publishEntrances.mockResolvedValue(undefined);
    });

    it("starts a drain, and queues a drain task no Agent leases, once DNS stopped listing the Server", async () => {
        await computeDecommissionService.requestNode("org-id", "compute-id", "worker-1", true);

        expect(mocks.nodeUpdate).toHaveBeenCalledWith({
            where: { id: "worker-id" },
            data: { status: "DECOMMISSIONING", lastError: null },
        });
        expect(mocks.drainStart).toHaveBeenCalledWith("compute-id", "worker-id");
        expect(mocks.taskUpsert).toHaveBeenCalledWith({
            where: { nodeId: "worker-id" },
            create: { nodeId: "worker-id", mode: "DRAIN", eraseData: true, status: "PENDING" },
            update: { mode: "DRAIN", eraseData: true, status: "PENDING", attempts: 0, lastError: null },
        });
        expect(mocks.publishEntrances).toHaveBeenCalledWith("compute-id");
        const [republishOrder] = mocks.publishEntrances.mock.invocationCallOrder;
        const [drainOrder] = mocks.drainStart.mock.invocationCallOrder;
        expect(republishOrder).toBeLessThan(drainOrder);
    });

    it("repeats only the uninstall of a Server whose cleanup failed after its drain", async () => {
        mocks.computeFindFirst.mockResolvedValue(computeWith({ ...worker, cleanupTask: { status: "FAILED" } }));

        await computeDecommissionService.requestNode("org-id", "compute-id", "worker-1", true);

        expect(mocks.drainStart).not.toHaveBeenCalled();
        expect(mocks.assertAppsCanLeave).not.toHaveBeenCalled();
        expect(mocks.taskUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                update: expect.objectContaining({ mode: "UNINSTALL", eraseData: true, status: "PENDING", attempts: 0 }),
            }),
        );
    });

    it("reserves the removal under the Compute's lease, after checking that the Apps can do without the Server", async () => {
        await computeDecommissionService.requestNode("org-id", "compute-id", "worker-1", false);

        expect(mocks.withLock).toHaveBeenCalledWith("compute-id", expect.any(Function));
        expect(mocks.assertAppsCanLeave).toHaveBeenCalledWith("org-id", "compute-id", "worker-1");
        expect(mocks.assertAppsCanLeave.mock.invocationCallOrder[0]).toBeLessThan(
            mocks.nodeUpdate.mock.invocationCallOrder[0],
        );
        expect(lease.fenced).toHaveBeenCalledOnce();
        expect(lease.fenced.mock.invocationCallOrder[0]).toBeLessThan(mocks.nodeUpdate.mock.invocationCallOrder[0]);
    });

    it("refuses to remove a Server the Apps cannot do without, before anything changes", async () => {
        mocks.assertAppsCanLeave.mockRejectedValueOnce(
            new Error("Keep at least one Apps Server: only Apps Servers run Apps."),
        );

        await expect(computeDecommissionService.requestNode("org-id", "compute-id", "worker-1", false)).rejects.toThrow(
            "Keep at least one Apps Server",
        );
        expect(mocks.nodeUpdate).not.toHaveBeenCalled();
        expect(mocks.publishEntrances).not.toHaveBeenCalled();
        expect(mocks.drainStart).not.toHaveBeenCalled();
    });

    it("still drains when the entrances cannot be published", async () => {
        mocks.publishEntrances.mockRejectedValue(new Error("DNS unavailable"));
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

        await computeDecommissionService.requestNode("org-id", "compute-id", "worker-1", false);

        expect(warn).toHaveBeenCalledWith("[Compute] Entrances not published before removal", expect.any(Error));
        expect(mocks.drainStart).toHaveBeenCalledWith("compute-id", "worker-id");
        warn.mockRestore();
    });

    it("does not drain a Server whose cleanup is already under way", async () => {
        mocks.computeFindFirst.mockResolvedValue(computeWith({ ...worker, cleanupTask: { status: "RUNNING" } }));

        await expect(computeDecommissionService.requestNode("org-id", "compute-id", "worker-1", false)).rejects.toThrow(
            "Cleanup of this Server is already under way.",
        );
        expect(mocks.drainStart).not.toHaveBeenCalled();
    });

    it("rejects an unknown Compute or Server", async () => {
        mocks.computeFindFirst.mockResolvedValueOnce(null);
        await expect(computeDecommissionService.requestNode("org-id", "missing", "worker-1", false)).rejects.toThrow(
            "Compute not found.",
        );
        await expect(computeDecommissionService.requestNode("org-id", "compute-id", "other", false)).rejects.toThrow(
            "Server not found.",
        );
    });
});

describe("Forgetting a Server", () => {
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    /** A Server with the facts `forgetNode` reads, heard from a minute ago. */
    const server = (name: string, facts: Record<string, unknown> = {}) => ({
        id: `${name}-id`,
        name,
        status: "ACTIVE",
        lostAt: null,
        lossConfirmedAt: null,
        lastSeenAt: minutesAgo(1),
        agentSessions: [],
        eventCursor: null,
        ...facts,
    });
    const gone = (name: string, facts: Record<string, unknown> = {}) =>
        server(name, { lastSeenAt: minutesAgo(6), ...facts });
    const forget = (name = "worker-1") => computeDecommissionService.forgetNode("org-id", "compute-id", name, name);

    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(process, "uptime").mockReturnValue(3600);
        mocks.ownershipCount.mockResolvedValue(0);
        mocks.nodeDeleteMany.mockResolvedValue({ count: 1 });
        mocks.volumeFindMany.mockResolvedValue([]);
        mocks.nodeCount.mockResolvedValue(1);
        mocks.publishEntrances.mockResolvedValue(undefined);
    });

    afterEach(() => vi.restoreAllMocks());

    it("closes a Server's session, then deletes it only while no session opened since", async () => {
        mocks.nodeFindMany.mockResolvedValue([server("worker-1", { status: "ERROR" })]);

        await forget();

        expect(mocks.closeServerSessions).toHaveBeenCalledWith("worker-1-id", "removed");
        expect(mocks.nodeDeleteMany).toHaveBeenCalledWith({
            where: { id: "worker-1-id", agentSessions: { none: { closedAt: null } } },
        });
        expect(mocks.closeServerSessions.mock.invocationCallOrder[0]).toBeLessThan(
            mocks.nodeDeleteMany.mock.invocationCallOrder[0] ?? 0,
        );
        expect(mocks.ownershipUpdateMany).toHaveBeenCalledWith({
            where: { movedFrom: "worker-1-id" },
            data: { movedFrom: null },
        });
        expect(mocks.replanMesh).toHaveBeenCalledWith("compute-id");
    });

    it("keeps a Server that connected again before its row went", async () => {
        mocks.nodeFindMany.mockResolvedValue([gone("worker-1")]);
        mocks.nodeDeleteMany.mockResolvedValue({ count: 0 });

        await expect(forget()).rejects.toThrow("worker-1 connected again, so it was not forgotten.");
        expect(mocks.ownershipUpdateMany).not.toHaveBeenCalled();
    });

    it("refuses an unconfirmed name, an unknown Server, one that never joined, and one heard from recently", async () => {
        await expect(
            computeDecommissionService.forgetNode("org-id", "compute-id", "worker-1", "worker"),
        ).rejects.toThrow("Enter the Server name exactly.");
        mocks.nodeFindMany.mockResolvedValueOnce([]);
        await expect(forget()).rejects.toThrow("Server not found.");
        mocks.nodeFindMany.mockResolvedValueOnce([server("worker-1", { agentSessions: [{ id: "session" }] })]);
        await expect(forget()).rejects.toThrow("Fastploy heard from worker-1 in the last 5 minutes.");
        mocks.nodeFindMany.mockResolvedValueOnce([server("worker-1", { lastSeenAt: minutesAgo(4) })]);
        await expect(forget()).rejects.toThrow("Fastploy heard from worker-1 in the last 5 minutes.");
        mocks.nodeFindMany.mockResolvedValueOnce([gone("worker-1", { status: "ENROLLING" })]);
        await expect(forget()).rejects.toThrow("worker-1 has not joined this Compute yet");
        expect(mocks.nodeDeleteMany).not.toHaveBeenCalled();
    });

    it("refuses while every Server of the Compute is offline at once, an outage rather than a lost Server", async () => {
        mocks.nodeFindMany.mockResolvedValue([gone("worker-1"), gone("worker-2", { lostAt: minutesAgo(2) })]);

        await expect(forget()).rejects.toThrow("Every Server of this Compute is offline at once");
        await expect(forget("worker-2")).rejects.toThrow("Every Server of this Compute is offline at once");
        expect(mocks.nodeDeleteMany).not.toHaveBeenCalled();
    });

    it("refuses every offline Server while the control plane has just started and Agents reconnect", async () => {
        vi.spyOn(process, "uptime").mockReturnValue(30);
        mocks.nodeFindMany.mockResolvedValue([gone("worker-1")]);

        await expect(forget()).rejects.toThrow("Fastploy heard from worker-1");
    });

    it("forgets an active Server the failure detector lost, or one offline for 5 minutes", async () => {
        mocks.nodeFindMany.mockResolvedValueOnce([server("worker-1", { lostAt: minutesAgo(1) }), server("web-1")]);
        await forget();
        mocks.nodeFindMany.mockResolvedValueOnce([gone("worker-1"), server("web-1")]);
        await forget();

        expect(mocks.nodeDeleteMany).toHaveBeenCalledTimes(2);
    });

    it("refuses while it owns a Cron job, waiting for the lease rule only when it is lost and others are left", async () => {
        mocks.ownershipCount.mockResolvedValueOnce(2);
        mocks.nodeFindMany.mockResolvedValueOnce([gone("worker-1", { lostAt: minutesAgo(1) }), server("web-1")]);
        await expect(forget()).rejects.toThrow(
            "worker-1 still owns 2 Cron jobs. Fastploy starts them on another Server only once its other Servers confirm",
        );
        mocks.ownershipCount.mockResolvedValueOnce(1);
        mocks.nodeFindMany.mockResolvedValueOnce([gone("worker-1")]);
        await expect(forget()).rejects.toThrow(
            "worker-1 still owns a Cron job. Delete it first, then forget worker-1.",
        );
        expect(mocks.closeServerSessions).not.toHaveBeenCalled();
        expect(mocks.nodeDeleteMany).not.toHaveBeenCalled();
    });

    it("refuses while it keeps Apps' Volumes, which would stay READY on no Server", async () => {
        mocks.volumeFindMany.mockResolvedValue([
            { app: { name: "web" } },
            { app: { name: "api" } },
            { app: { name: "web" } },
        ]);
        mocks.nodeFindMany.mockResolvedValueOnce([gone("worker-1")]);
        await expect(forget()).rejects.toThrow(
            "The Volumes of api and web are on worker-1. Delete those Apps or their Volumes first, then forget worker-1.",
        );
        expect(mocks.volumeFindMany).toHaveBeenCalledWith({
            where: { serverId: "worker-1-id" },
            select: { app: { select: { name: true } } },
        });
        const confirmed = { lostAt: minutesAgo(3), lossConfirmedAt: minutesAgo(2) };
        mocks.nodeFindMany.mockResolvedValueOnce([gone("worker-1", confirmed), server("web-1")]);
        await expect(forget()).rejects.toThrow("Restore each on another Server from the App's page");
        expect(mocks.nodeDeleteMany).not.toHaveBeenCalled();
    });

    it("lists the Web traffic Servers left in DNS, or empties it when none is left", async () => {
        mocks.nodeFindMany.mockResolvedValueOnce([gone("worker-1"), server("web-1")]);
        await forget();
        expect(mocks.nodeCount).toHaveBeenCalledWith({
            where: { computeId: "compute-id", status: "ACTIVE", roles: { has: "ingress" } },
        });
        expect(mocks.publishEntrances).toHaveBeenCalledWith("compute-id");
        expect(mocks.unpublishCompute).not.toHaveBeenCalled();

        mocks.nodeCount.mockResolvedValue(0);
        mocks.nodeFindMany.mockResolvedValueOnce([gone("worker-1")]);
        await forget();
        expect(mocks.computeUpdate).toHaveBeenCalledWith({
            where: { id: "compute-id" },
            data: { entranceAddresses: [], entranceDnsPending: false },
        });
        expect(mocks.unpublishCompute).toHaveBeenCalledWith("compute-id");
        expect(mocks.syncCloudflareCompute).toHaveBeenCalledWith("compute-id");
        expect(mocks.publishEntrances).toHaveBeenCalledTimes(1);
    });
});

describe("completed cleanup reconciliation", () => {
    const cleaned = (id: string, computeId: string, decommissioning: boolean) => ({
        id,
        computeId,
        name: `server-${id}`,
        compute: { decommission: decommissioning ? { id: `decommission-${computeId}` } : null },
    });

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.taskCount.mockResolvedValue(0);
    });

    it("closes a removed Server's session before deleting its record", async () => {
        mocks.nodeFindMany.mockResolvedValue([cleaned("1", "compute-a", false)]);

        await computeDecommissionService.reconcileCompletedTasks();

        expect(mocks.replanMesh).toHaveBeenCalledWith("compute-a");
        expect(mocks.nodeDeleteMany).toHaveBeenCalledWith({ where: { id: "1" } });
        expect(mocks.closeServerSessions).toHaveBeenCalledWith("1", "removed");
        expect(mocks.closeServerSessions.mock.invocationCallOrder[0]).toBeLessThan(
            mocks.nodeDeleteMany.mock.invocationCallOrder[0] ?? 0,
        );
    });

    it("tells the open Compute page once a removed Server is gone", async () => {
        mocks.nodeFindMany.mockResolvedValue([cleaned("1", "compute-a", false)]);

        await computeDecommissionService.reconcileCompletedTasks();

        expect(vi.mocked(liveChangeSignal.publish).mock.calls.map(([change]) => change)).toEqual([
            { topic: "compute", id: "compute-a" },
        ]);
    });

    it("keeps a Server for the next pass when its session cannot be closed and continues with the others", async () => {
        mocks.nodeFindMany.mockResolvedValue([cleaned("1", "compute-a", false), cleaned("2", "compute-a", false)]);
        mocks.closeServerSessions.mockRejectedValueOnce(new Error("Gateway unavailable"));
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

        await computeDecommissionService.reconcileCompletedTasks();

        expect(mocks.nodeDeleteMany).toHaveBeenCalledTimes(1);
        expect(mocks.nodeDeleteMany).toHaveBeenCalledWith({ where: { id: "2" } });
        expect(error).toHaveBeenCalledWith("[Compute] Cleaned Server server-1 not removed", expect.any(Error));
        error.mockRestore();
    });

    it("finalizes each decommissioned Compute once and continues after one fails", async () => {
        mocks.nodeFindMany.mockResolvedValue([
            cleaned("1", "compute-a", true),
            cleaned("2", "compute-a", true),
            cleaned("3", "compute-b", true),
        ]);
        mocks.computeFindUnique.mockResolvedValue({ organizationId: "org" });
        mocks.detachCloudflareDomains.mockRejectedValueOnce(new Error("Cloudflare API 503"));
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

        await computeDecommissionService.reconcileCompletedTasks();

        expect(mocks.detachCloudflareDomains.mock.calls).toEqual([["compute-a"], ["compute-b"]]);
        expect(mocks.decommissionUpdate).toHaveBeenCalledWith({
            where: { computeId: "compute-a" },
            data: { status: "PARTIAL", lastError: "Cloudflare API 503" },
        });
        expect(mocks.computeDelete).toHaveBeenCalledWith({ where: { id: "compute-b" } });
        expect(error).toHaveBeenCalledWith(
            "[Compute] Decommission of Compute compute-a not finalized",
            expect.any(Error),
        );
        error.mockRestore();
    });

    it("waits for every Server of a decommissioned Compute", async () => {
        mocks.nodeFindMany.mockResolvedValue([cleaned("1", "compute-a", true)]);
        mocks.taskCount.mockResolvedValue(1);

        await computeDecommissionService.reconcileCompletedTasks();

        expect(mocks.detachCloudflareDomains).not.toHaveBeenCalled();
        expect(mocks.computeDelete).not.toHaveBeenCalled();
    });
});

describe("Drains of Servers being removed", () => {
    const draining = { id: "task-1", node: { id: "worker-id", computeId: "compute-id", name: "worker-1" } };

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.taskFindMany.mockResolvedValue([draining]);
        mocks.taskDeleteMany.mockResolvedValue({ count: 1 });
        mocks.publishEntrances.mockResolvedValue(undefined);
    });

    it("waits while Apps still move, without touching the task", async () => {
        mocks.drainProgress.mockResolvedValue({ done: false, waiting: "Starting web on other Servers." });

        await computeDecommissionService.advanceDrains();

        expect(mocks.taskFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { mode: "DRAIN" } }));
        expect(mocks.drainProgress).toHaveBeenCalledWith("compute-id", "worker-id", { moveVolumes: true });
        expect(mocks.taskUpdateMany).not.toHaveBeenCalled();
        expect(mocks.taskDeleteMany).not.toHaveBeenCalled();
    });

    it("queues the uninstall for the Server's Agent once nothing is left on it", async () => {
        mocks.drainProgress.mockResolvedValue({ done: true });

        await computeDecommissionService.advanceDrains();

        expect(mocks.taskUpdateMany).toHaveBeenCalledWith({
            where: { id: "task-1", mode: "DRAIN" },
            data: { mode: "UNINSTALL", status: "PENDING", attempts: 0, lastError: null },
        });
    });

    it("stops a removal whose drain cannot finish, saying why, and the Server serves and takes Apps again", async () => {
        const why = "db keeps its data on worker-1, and it cannot move now: worker-2 is not connected.";
        mocks.drainProgress.mockResolvedValue({ done: false, waiting: why, failed: why });

        await computeDecommissionService.advanceDrains();

        expect(mocks.taskDeleteMany).toHaveBeenCalledWith({ where: { nodeId: "worker-id", mode: "DRAIN" } });
        expect(mocks.nodeUpdate).toHaveBeenCalledWith({
            where: { id: "worker-id" },
            data: { status: "ACTIVE", lastError: why },
        });
        expect(mocks.drainStop).toHaveBeenCalledWith("compute-id", "worker-id");
        expect(mocks.publishEntrances).toHaveBeenCalledWith("compute-id");
    });

    it("leaves a removal another process stopped meanwhile, and logs a drain that failed to advance", async () => {
        mocks.drainProgress.mockResolvedValueOnce({ done: false, waiting: "x", failed: "x" });
        mocks.taskDeleteMany.mockResolvedValueOnce({ count: 0 });
        await computeDecommissionService.advanceDrains();
        expect(mocks.nodeUpdate).not.toHaveBeenCalled();
        expect(mocks.drainStop).not.toHaveBeenCalled();

        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        mocks.drainProgress.mockRejectedValueOnce(new Error("database down"));
        await computeDecommissionService.advanceDrains();
        expect(error).toHaveBeenCalledWith("[Compute] The drain of worker-1 did not advance.", expect.any(Error));
        error.mockRestore();
    });

    it("never leases a drain task to the Server's Agent", async () => {
        mocks.authorize.mockResolvedValue(node());
        mocks.taskFindUnique.mockResolvedValue({ id: "task-1", status: "PENDING", attempts: 0, mode: "DRAIN" });

        await expect(leaseTask("credential")).resolves.toBeNull();
        expect(mocks.taskUpdateMany).not.toHaveBeenCalled();
    });
});

describe("Keeping a Server", () => {
    const stopped = {
        id: "worker-id",
        computeId: "compute-id",
        name: "worker-1",
        status: "ACTIVE",
        lastError: "web could not move to another Server.",
        cleanupTask: null as { status: string; mode: string } | null,
        compute: { decommission: null as { id: string } | null },
    };

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.withLock.mockImplementation(holdLease);
        mocks.publishEntrances.mockResolvedValue(undefined);
        mocks.taskDeleteMany.mockResolvedValue({ count: 1 });
    });

    it("stops a removal still draining: the Server takes Apps again and DNS lists it", async () => {
        mocks.nodeFindFirst.mockResolvedValue({
            ...stopped,
            status: "DECOMMISSIONING",
            lastError: null,
            cleanupTask: { status: "PENDING", mode: "DRAIN" },
        });

        await computeDecommissionService.keepNode("org-id", "compute-id", "worker-1");

        expect(mocks.nodeFindFirst).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { computeId: "compute-id", name: "worker-1", compute: { organizationId: "org-id" } },
            }),
        );
        expect(mocks.taskDeleteMany).toHaveBeenCalledWith({ where: { nodeId: "worker-id", mode: "DRAIN" } });
        expect(mocks.nodeUpdate).toHaveBeenCalledWith({
            where: { id: "worker-id" },
            data: { status: "ACTIVE", lastError: null },
        });
        expect(mocks.drainStop).toHaveBeenCalledWith("compute-id", "worker-id");
        expect(mocks.publishEntrances).toHaveBeenCalledWith("compute-id");
    });

    it("dismisses the reason of a removal that stopped", async () => {
        mocks.nodeFindFirst.mockResolvedValue(stopped);

        await computeDecommissionService.keepNode("org-id", "compute-id", "worker-1");
        expect(mocks.nodeUpdate).toHaveBeenCalledWith({
            where: { id: "worker-id" },
            data: { status: "ACTIVE", lastError: null, schedulable: true },
        });
        expect(mocks.drainStop).not.toHaveBeenCalled();
    });

    it.each([
        ["a Server it does not know", null, "Server not found."],
        [
            "a Server of a Compute being decommissioned",
            { ...stopped, compute: { decommission: { id: "d" } } },
            "being decommissioned",
        ],
        [
            "a Server whose software Fastploy started removing",
            { ...stopped, cleanupTask: { status: "FAILED", mode: "UNINSTALL" } },
            "already started removing",
        ],
        ["a Server with no stopped removal", { ...stopped, lastError: null }, "no stopped removal"],
    ])("refuses %s", async (_case, found, message) => {
        mocks.nodeFindFirst.mockResolvedValue(found);

        await expect(computeDecommissionService.keepNode("org-id", "compute-id", "worker-1")).rejects.toThrow(message);
        expect(mocks.nodeUpdate).not.toHaveBeenCalled();
        expect(mocks.drainStop).not.toHaveBeenCalled();
    });
});
