import { Prisma } from "@prisma/client";
import { cleanSecurityReport, securityReportAsJson } from "@/__tests__/server-security-test.utils";
import { ServiceException } from "@/shared/model/service.exception.model";

const mocks = vi.hoisted(() => ({
    policyFindMany: vi.fn(),
    policyUpdate: vi.fn(),
    nodeFindMany: vi.fn(),
    nodeUpdate: vi.fn(),
    nodeUpdateMany: vi.fn(),
    runCount: vi.fn(),
    runCreate: vi.fn(),
    runFindMany: vi.fn(),
    runUpdate: vi.fn(),
    stepFindFirst: vi.fn(),
    stepUpdate: vi.fn(),
    stepUpdateMany: vi.fn(),
    organizationFindUniqueOrThrow: vi.fn(),
    executeRaw: vi.fn(),
    getPolicy: vi.fn(),
    authorize: vi.fn(),
    getServerInfo: vi.fn(),
    withdrawEndpoints: vi.fn(),
    setNodeStatus: vi.fn(),
    restoreEndpoints: vi.fn(),
    failedFindMany: vi.fn(),
    computeFailedFindMany: vi.fn(),
    failedCreateMany: vi.fn(),
    replicaCount: vi.fn(),
    drainStart: vi.fn(),
    drainStop: vi.fn(),
    drainProgress: vi.fn(),
    desiredFor: vi.fn(),
    signalNodeWork: vi.fn(),
    signalSystemUpdate: vi.fn(),
    send: vi.fn(),
    emailEnabled: vi.fn(),
    origin: vi.fn(),
    publishEntrances: vi.fn(),
    mayLeave: vi.fn(),
    maintenanceUpdating: vi.fn(),
    agentWorkFindFirst: vi.fn(),
}));

vi.mock("../adapters/db.client", () => {
    const client = {
        computeSecurityPolicy: { findMany: mocks.policyFindMany, update: mocks.policyUpdate },
        computeNode: { findMany: mocks.nodeFindMany, update: mocks.nodeUpdate, updateMany: mocks.nodeUpdateMany },
        systemUpdateRun: {
            count: mocks.runCount,
            create: mocks.runCreate,
            findMany: mocks.runFindMany,
            update: mocks.runUpdate,
        },
        systemUpdateStep: {
            findFirst: mocks.stepFindFirst,
            update: mocks.stepUpdate,
            updateMany: mocks.stepUpdateMany,
        },
        replica: { count: mocks.replicaCount },
        agentWork: { findFirst: mocks.agentWorkFindFirst },
        failedKernel: { findMany: mocks.failedFindMany },
        computeFailedKernel: { findMany: mocks.computeFailedFindMany, createMany: mocks.failedCreateMany },
        organization: { findUniqueOrThrow: mocks.organizationFindUniqueOrThrow },
        $executeRaw: mocks.executeRaw,
        $transaction: (work: (tx: unknown) => Promise<unknown>) => work(client),
    };
    return { default: { client } };
});
vi.mock("./security-policy.service", () => ({ default: { getPolicy: mocks.getPolicy } }));
vi.mock("./compute-server.service", () => ({
    default: {
        getServerInfo: mocks.getServerInfo,
        withdrawEndpoints: mocks.withdrawEndpoints,
        setNodeStatus: mocks.setNodeStatus,
        restoreEndpoints: mocks.restoreEndpoints,
    },
}));
vi.mock("../runtime/drain.service", () => ({
    default: { start: mocks.drainStart, stop: mocks.drainStop, progress: mocks.drainProgress },
}));
vi.mock("../runtime/workload-desired.service", () => ({ default: { desiredFor: mocks.desiredFor } }));
vi.mock("./maintenance.service", () => ({ default: { updatingOn: mocks.maintenanceUpdating } }));
vi.mock("./system-update-signal.utils", () => ({ signalSystemUpdate: mocks.signalSystemUpdate }));
vi.mock("../utils/pg-lock.utils", () => ({
    tryWithSessionLock: async (_key: string, work: () => Promise<unknown>) => ({ held: true, value: await work() }),
    withSessionLock: (_key: string, work: () => Promise<unknown>) => work(),
}));
vi.mock("./node-work-signal.utils", () => ({ signalNodeWork: mocks.signalNodeWork }));
vi.mock("./entrance.service", () => ({ default: { publish: mocks.publishEntrances, mayLeave: mocks.mayLeave } }));
vi.mock("../platform/email.service", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../platform/email.service")>()),
    default: { send: mocks.send },
}));
vi.mock("../config/platform-config", () => ({ isEmailDeliveryEnabled: mocks.emailEnabled }));
vi.mock("../utils/public-origin.utils", () => ({ configuredPublicOrigin: mocks.origin }));

import systemUpdateService from "./system-update.service";

const now = new Date("2026-09-27T03:10:00Z");
const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
const nodes = [
    { id: "control", name: "test-bed-1" },
    { id: "app", name: "test-bed-2" },
];
const policy = {
    automaticSecurityUpdates: true,
    automaticRestarts: true,
    monthlyUpdates: true,
    restartDay: 0,
    restartHour: 3,
    timeZone: "UTC",
};

function report(overrides: { bootId?: string; restart?: boolean } = {}) {
    const facts = cleanSecurityReport(now);
    facts.bootId = overrides.bootId ?? "boot-1";
    facts.restartRequired.required = overrides.restart ?? false;
    return securityReportAsJson(facts);
}

function step(overrides: Record<string, unknown> = {}, node: Record<string, unknown> = {}) {
    return {
        id: "step-1",
        runId: "run-1",
        nodeId: "app",
        action: "UPDATE_SECURITY",
        state: "PENDING",
        drained: false,
        bootIdBefore: null,
        phaseStartedAt: minutesAgo(1),
        node: {
            name: "test-bed-2",
            status: "ACTIVE",
            lastSeenAt: minutesAgo(0.5),
            capabilities: [],
            securityReport: { facts: report() },
            eventCursor: { heartbeatAt: minutesAgo(0.5), runtimeHealthy: true, workloadsRevision: "rev-1" },
            ...node,
        },
        ...overrides,
    };
}

const run = { id: "run-1", computeId: "compute-1" };
const NO_RUNTIME = "Fastploy's runtime does not answer on the restarted Server, so it cannot run Apps.";

beforeEach(() => {
    vi.clearAllMocks();
    mocks.publishEntrances.mockRejectedValue(new Error("Cloudflare is down"));
    mocks.mayLeave.mockResolvedValue(true);
    mocks.maintenanceUpdating.mockResolvedValue(false);
    mocks.stepUpdateMany.mockResolvedValue({ count: 1 });
    mocks.nodeFindMany.mockResolvedValue(nodes);
    mocks.runCount.mockResolvedValue(0);
    mocks.getServerInfo.mockResolvedValue([
        { name: "test-bed-1", connected: true, roles: ["general"] },
        { name: "test-bed-2", connected: true, roles: ["general"] },
    ]);
    mocks.failedFindMany.mockResolvedValue([{ release: "7.0.0-42-generic" }]);
    mocks.computeFailedFindMany.mockResolvedValue([]);
    mocks.drainProgress.mockResolvedValue({ done: true });
    mocks.replicaCount.mockResolvedValue(0);
    mocks.desiredFor.mockResolvedValue({ revision: "rev-1" });
    mocks.getPolicy.mockResolvedValue({ ...policy, lockdown: "STANDARD" });
    mocks.runFindMany.mockResolvedValue([run]);
    mocks.agentWorkFindFirst.mockResolvedValue({ state: "SUCCEEDED" });
});

async function recordOperation(
    credential: string,
    result: Parameters<typeof systemUpdateService.recordOperationFor>[1],
): Promise<boolean> {
    const node = await mocks.authorize(credential);
    if (!node) return false;
    return systemUpdateService.recordOperationFor(node.id, result);
}

describe("settings and starting runs", () => {
    it("saves the settings and wakes every Server for its new desired state", async () => {
        await systemUpdateService.saveSettings("compute-1", { ...policy, timeZone: "Europe/Paris" });
        expect(mocks.policyUpdate).toHaveBeenCalledWith({
            where: { computeId: "compute-1" },
            data: { ...policy, timeZone: "Europe/Paris" },
        });
        expect(mocks.signalNodeWork.mock.calls).toEqual([["control"], ["app"]]);
        await expect(systemUpdateService.saveSettings("compute-1", { ...policy, timeZone: "Mars" })).rejects.toThrow();
    });

    it("starts a run by hand on every Server, by name, or on one", async () => {
        await systemUpdateService.start("compute-1", "UPDATE_ALL", null, "owner@example.com");
        expect(mocks.executeRaw).toHaveBeenCalled();
        expect(mocks.runCreate).toHaveBeenCalledWith({
            data: {
                computeId: "compute-1",
                trigger: "MANUAL",
                requestedByEmail: "owner@example.com",
                steps: {
                    create: [
                        { nodeId: "control", action: "UPDATE_ALL", position: 0 },
                        { nodeId: "app", action: "UPDATE_ALL", position: 1 },
                    ],
                },
            },
        });

        await systemUpdateService.start("compute-1", "RESTART", "control", "owner@example.com");
        expect(mocks.runCreate.mock.calls[1][0].data.steps.create).toEqual([
            { nodeId: "control", action: "RESTART", position: 0 },
        ]);
        await expect(systemUpdateService.start("compute-1", "RESTART", "other", "x")).rejects.toThrow(
            "That Server is not part of this Compute.",
        );
    });

    it("tries a kernel that did not boot again only when someone starts a Restart", async () => {
        await systemUpdateService.start("compute-1", "RESTART_IF_NEEDED", null, "owner@example.com");
        await systemUpdateService.start("compute-1", "UPDATE_ALL", "app", "owner@example.com");
        expect(mocks.nodeUpdateMany).not.toHaveBeenCalled();
        await systemUpdateService.start("compute-1", "RESTART", "app", "owner@example.com");
        expect(mocks.nodeUpdateMany).toHaveBeenCalledExactlyOnceWith({
            where: { id: { in: ["app"] } },
            data: { unbootableKernel: null },
        });
    });

    it("refuses a second run while one is going", async () => {
        mocks.runCount.mockResolvedValue(1);
        await expect(systemUpdateService.start("compute-1", "RESTART", null, "x")).rejects.toThrow(
            "A system update is already running on this Compute.",
        );
        await expect(systemUpdateService.isRunning("compute-1")).resolves.toBe(true);
        mocks.runCount.mockResolvedValue(0);
        await expect(systemUpdateService.isRunning("compute-1")).resolves.toBe(false);
    });
});

describe("startDueWindows", () => {
    const due = (overrides: Record<string, unknown> = {}) => ({ computeId: "compute-1", ...policy, ...overrides });

    it("installs every update in the first window of a month, then restarts Servers that need it", async () => {
        mocks.policyFindMany.mockResolvedValue([due()]);
        await systemUpdateService.startDueWindows(new Date("2026-10-04T03:30:00Z"));
        expect(mocks.runCreate.mock.calls[0][0].data).toMatchObject({
            trigger: "WINDOW",
            windowStart: new Date("2026-10-04T03:00:00Z"),
            steps: {
                create: [
                    { nodeId: "control", action: "UPDATE_ALL", position: 0 },
                    { nodeId: "app", action: "UPDATE_ALL", position: 1 },
                    { nodeId: "control", action: "RESTART_IF_NEEDED", position: 2 },
                    { nodeId: "app", action: "RESTART_IF_NEEDED", position: 3 },
                ],
            },
        });
    });

    it("only restarts in later windows, and starts nothing outside a window or with nothing to do", async () => {
        mocks.policyFindMany.mockResolvedValue([
            due(),
            due({ computeId: "idle", automaticRestarts: false }),
            due({ computeId: "elsewhere", restartHour: 9 }),
        ]);
        await systemUpdateService.startDueWindows(now);
        expect(mocks.runCreate).toHaveBeenCalledTimes(1);
        expect(
            mocks.runCreate.mock.calls[0][0].data.steps.create.map(({ action }: { action: string }) => action),
        ).toEqual(["RESTART_IF_NEEDED", "RESTART_IF_NEEDED"]);
    });

    it("leaves a window that already has its run or a busy Compute, and goes on past a Compute that fails", async () => {
        mocks.policyFindMany.mockResolvedValue([due()]);
        mocks.runCreate.mockRejectedValueOnce(
            new Prisma.PrismaClientKnownRequestError("duplicate", { code: "P2002", clientVersion: "7" }),
        );
        await expect(systemUpdateService.startDueWindows(now)).resolves.toBeUndefined();
        mocks.runCount.mockResolvedValueOnce(1);
        await expect(systemUpdateService.startDueWindows(now)).resolves.toBeUndefined();

        const failure = new Error("connection lost");
        const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
        mocks.policyFindMany.mockResolvedValue(
            Array.from({ length: 12 }, (_, index) => ({ ...due(), computeId: `compute-${index}` })),
        );
        mocks.runCreate.mockClear();
        mocks.runCreate.mockRejectedValueOnce(failure);
        await systemUpdateService.startDueWindows(now);
        expect(mocks.runCreate).toHaveBeenCalledTimes(12);
        expect(logged).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("The window of Compute"), failure);
        logged.mockRestore();
    });
});

describe("advancing a run", () => {
    it("completes a run without steps left, and fails a phase that took too long", async () => {
        mocks.stepFindFirst.mockResolvedValueOnce(null);
        await systemUpdateService.advanceRuns(now);
        expect(mocks.runUpdate).toHaveBeenCalledWith({
            where: { id: "run-1" },
            data: { state: "COMPLETED", lastError: null, finishedAt: expect.any(Date) },
        });

        mocks.stepFindFirst.mockResolvedValueOnce(step({ state: "RUNNING", phaseStartedAt: minutesAgo(91) }));
        await systemUpdateService.advanceRuns(now);
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: expect.objectContaining({ state: "FAILED", error: "The Server did not finish within 90 minutes." }),
        });
        expect(mocks.runUpdate).toHaveBeenLastCalledWith({
            where: { id: "run-1" },
            data: {
                state: "FAILED",
                lastError: "test-bed-2: The Server did not finish within 90 minutes.",
                finishedAt: expect.any(Date),
            },
        });
    });

    it("logs a run that cannot advance and carries on with the next", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        mocks.runFindMany.mockResolvedValue([run, { id: "run-2", computeId: "compute-2" }]);
        mocks.stepFindFirst.mockRejectedValueOnce(new Error("database down")).mockResolvedValueOnce(null);
        await systemUpdateService.advanceRuns(now);
        expect(error).toHaveBeenCalledWith("[SystemUpdates] Run run-1 could not advance.", expect.any(Error));
        expect(mocks.runUpdate).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "run-2" } }));
        error.mockRestore();
    });

    it("skips a removed Server and a restart that is not needed", async () => {
        mocks.stepFindFirst.mockResolvedValueOnce(step({}, { status: "DECOMMISSIONING" }));
        await systemUpdateService.advanceRuns(now);
        mocks.stepFindFirst.mockResolvedValueOnce(step({ action: "RESTART_IF_NEEDED" }));
        await systemUpdateService.advanceRuns(now);
        mocks.stepFindFirst.mockResolvedValueOnce(step({ action: "RESTART_IF_NEEDED" }, { securityReport: null }));
        await systemUpdateService.advanceRuns(now);
        expect(mocks.stepUpdate.mock.calls.map(([call]) => call.data.state)).toEqual(["SKIPPED", "SKIPPED", "SKIPPED"]);
    });

    it("waits for an offline Server", async () => {
        mocks.stepFindFirst.mockResolvedValueOnce(step({}, { lastSeenAt: minutesAgo(3) }));
        await systemUpdateService.advanceRuns(now);
        mocks.stepFindFirst.mockResolvedValueOnce(step({}, { lastSeenAt: null }));
        await systemUpdateService.advanceRuns(now);
        expect(mocks.stepUpdate).not.toHaveBeenCalled();
    });

    it("sends an install to its Server, remembering the boot it started from", async () => {
        mocks.stepFindFirst.mockResolvedValueOnce(step());
        await systemUpdateService.advanceRuns(now);
        expect(mocks.stepUpdate).toHaveBeenCalledWith({
            where: { id: "step-1" },
            data: { state: "RUNNING", drained: false, bootIdBefore: "boot-1", phaseStartedAt: now },
        });
        expect(mocks.withdrawEndpoints).not.toHaveBeenCalled();
        expect(mocks.signalNodeWork).toHaveBeenCalledWith("app");
    });

    it("drains a restarting Server first, then takes what stayed out of every endpoint as it restarts", async () => {
        const restart = () =>
            step({ action: "RESTART_IF_NEEDED" }, { securityReport: { facts: report({ restart: true }) } });
        mocks.getServerInfo.mockResolvedValueOnce([
            { name: "test-bed-1", connected: false, roles: ["general"] },
            { name: "test-bed-2", connected: true, roles: ["general"] },
        ]);
        mocks.stepFindFirst.mockResolvedValueOnce(restart());
        await systemUpdateService.advanceRuns(now);
        expect(mocks.drainStart).not.toHaveBeenCalled();
        expect(mocks.stepUpdate).not.toHaveBeenCalled();

        mocks.drainProgress.mockResolvedValueOnce({
            done: false,
            waiting: "Starting web on other Servers before it stops here.",
        });
        mocks.stepFindFirst.mockResolvedValueOnce(restart());
        await systemUpdateService.advanceRuns(now);
        expect(mocks.drainStart).toHaveBeenCalledWith("compute-1", "app");
        expect(mocks.drainProgress).toHaveBeenCalledWith("compute-1", "app", { moveVolumes: false });
        expect(mocks.withdrawEndpoints).not.toHaveBeenCalled();
        expect(mocks.stepUpdate).not.toHaveBeenCalled();

        mocks.mayLeave.mockResolvedValueOnce(false);
        mocks.stepFindFirst.mockResolvedValueOnce(restart());
        await systemUpdateService.advanceRuns(now);
        // Its databases stay reachable while resolvers forget the Server.
        expect(mocks.setNodeStatus).toHaveBeenCalledWith("compute-1", "test-bed-2", false);
        expect(mocks.withdrawEndpoints).not.toHaveBeenCalled();
        expect(mocks.publishEntrances).toHaveBeenCalledWith("compute-1");
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({ where: { id: "step-1" }, data: { drained: true } });

        const drained = step(
            { action: "RESTART_IF_NEEDED", drained: true },
            { securityReport: { facts: report({ restart: true }) } },
        );
        mocks.stepFindFirst.mockResolvedValueOnce(drained);
        await systemUpdateService.advanceRuns(now);
        expect(mocks.mayLeave).toHaveBeenLastCalledWith("app", now);
        expect(mocks.withdrawEndpoints).toHaveBeenCalledExactlyOnceWith("compute-1", "test-bed-2");
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: expect.objectContaining({ state: "RUNNING", drained: true, bootIdBefore: "boot-1" }),
        });
    });

    it("fails a restart whose drain cannot finish, saying why, and the Server keeps serving its Apps", async () => {
        const why = "web could not move to another Server. No Server has 2 GB of memory free.";
        mocks.drainProgress.mockResolvedValueOnce({ done: false, waiting: "web cannot move.", failed: why });
        mocks.stepFindFirst.mockResolvedValueOnce(step({ action: "RESTART" }));
        await systemUpdateService.advanceRuns(now);
        expect(mocks.withdrawEndpoints).not.toHaveBeenCalled();
        expect(mocks.drainStop).toHaveBeenCalledWith("compute-1", "app");
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: expect.objectContaining({ state: "FAILED", error: why }),
        });
        expect(mocks.runUpdate).toHaveBeenLastCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ lastError: `test-bed-2: ${why}` }) }),
        );
    });

    it("restarts in place when the other Servers run no Apps", async () => {
        mocks.getServerInfo.mockResolvedValue([
            { name: "test-bed-2", connected: true, roles: ["general"] },
            { name: "builder-1", connected: true, roles: ["build"] },
        ]);
        mocks.stepFindFirst.mockResolvedValueOnce(step({ action: "RESTART" }));
        await systemUpdateService.advanceRuns(now);
        expect(mocks.withdrawEndpoints).not.toHaveBeenCalled();
        expect(mocks.drainStart).not.toHaveBeenCalled();
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: expect.objectContaining({ state: "RUNNING", drained: false }),
        });
    });

    it("restarts a one-Server Compute in place", async () => {
        mocks.getServerInfo.mockResolvedValue([{ name: "test-bed-2", connected: true, roles: [] }]);
        mocks.stepFindFirst.mockResolvedValueOnce(step({ action: "RESTART" }));
        await systemUpdateService.advanceRuns(now);
        expect(mocks.withdrawEndpoints).not.toHaveBeenCalled();
        expect(mocks.drainStart).not.toHaveBeenCalled();
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: expect.objectContaining({ state: "RUNNING", drained: false }),
        });
    });

    it("checks a restarted Server before it takes Apps again, then waits until it started its Apps", async () => {
        const restarting = (bootId: string) =>
            step(
                { action: "RESTART", state: "RESTARTING", drained: true, bootIdBefore: "boot-1" },
                { securityReport: { facts: report({ bootId }) } },
            );
        mocks.stepFindFirst.mockResolvedValueOnce(restarting("boot-1"));
        await systemUpdateService.advanceRuns(now);
        mocks.getServerInfo.mockResolvedValueOnce([{ name: "test-bed-2", connected: false, roles: [] }]);
        mocks.stepFindFirst.mockResolvedValueOnce(restarting("boot-2"));
        await systemUpdateService.advanceRuns(now);
        mocks.stepFindFirst.mockResolvedValueOnce(step({ state: "RESTARTING" }, { securityReport: null }));
        await systemUpdateService.advanceRuns(now);
        // Back in a new boot, the Server waits for its Agent to say the restart went as asked.
        for (const item of [null, { state: "RESTARTING" }]) {
            mocks.agentWorkFindFirst.mockResolvedValueOnce(item);
            mocks.stepFindFirst.mockResolvedValueOnce(restarting("boot-2"));
            await systemUpdateService.advanceRuns(now);
        }
        expect(mocks.agentWorkFindFirst).toHaveBeenLastCalledWith({
            where: { serverId: "app", kind: "reboot", source: { startsWith: "step-1:RESTART" } },
            orderBy: { createdAt: "desc" },
            select: { state: true },
        });
        expect(mocks.stepUpdate).not.toHaveBeenCalled();

        mocks.stepFindFirst.mockResolvedValueOnce(restarting("boot-2"));
        await systemUpdateService.advanceRuns(now);
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: {
                state: "CHECKING",
                phaseStartedAt: expect.any(Date),
                runtimeCheckedAt: null,
                runtimeCheckError: null,
            },
        });
        expect(mocks.signalNodeWork).toHaveBeenCalledWith("app");
        expect(mocks.restoreEndpoints).not.toHaveBeenCalled();

        const checking = (eventCursor: Record<string, unknown>) =>
            step({ action: "RESTART", state: "CHECKING", drained: true }, { eventCursor });
        mocks.stepFindFirst.mockResolvedValueOnce(
            checking({ heartbeatAt: minutesAgo(2), runtimeHealthy: true, workloadsRevision: "rev-1" }),
        );
        await systemUpdateService.advanceRuns(now);
        expect(mocks.stepUpdate).toHaveBeenCalledTimes(1);

        mocks.stepFindFirst.mockResolvedValueOnce(
            checking({ heartbeatAt: minutesAgo(0.5), runtimeHealthy: true, workloadsRevision: "rev-1" }),
        );
        await systemUpdateService.advanceRuns(now);
        expect(mocks.restoreEndpoints).toHaveBeenCalledWith("compute-1", "test-bed-2");
        expect(mocks.drainStop).toHaveBeenCalledWith("compute-1", "app");
        expect(mocks.publishEntrances).toHaveBeenCalledExactlyOnceWith("compute-1");
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: { state: "SETTLING", drained: false, phaseStartedAt: expect.any(Date) },
        });

        mocks.replicaCount.mockResolvedValue(1);
        mocks.desiredFor.mockResolvedValueOnce({ revision: "rev-2" });
        mocks.stepFindFirst.mockResolvedValueOnce(step({ state: "SETTLING" }));
        await systemUpdateService.advanceRuns(now);
        expect(mocks.desiredFor).toHaveBeenCalledWith("app");
        expect(mocks.stepUpdate).toHaveBeenCalledTimes(2);
        mocks.stepFindFirst.mockResolvedValueOnce(step({ state: "SETTLING" }));
        await systemUpdateService.advanceRuns(now);
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: { state: "DONE", finishedAt: expect.any(Date) },
        });
    });

    it("makes a kernel that passed the default, and goes back from one that failed, for its Compute", async () => {
        const kernels = (running: string) => {
            const facts = cleanSecurityReport(now);
            facts.bootId = "boot-2";
            facts.kernel = {
                running,
                newestInstalled: "7.0.0-44-generic",
                installed: ["7.0.0-44-generic", "7.0.0-38-generic"],
            };
            return { securityReport: { facts: securityReportAsJson(facts) }, agentVersion: "0.7.0" };
        };
        const tried = {
            action: "RESTART",
            drained: true,
            kernelBefore: "7.0.0-38-generic",
            kernelTarget: "7.0.0-44-generic",
        };
        const silentRuntime = (running: string) => ({
            ...kernels(running),
            eventCursor: { heartbeatAt: minutesAgo(0.5), runtimeHealthy: false, workloadsRevision: "rev-1" },
        });

        mocks.stepFindFirst.mockResolvedValueOnce(step({ ...tried, state: "CHECKING" }, kernels("7.0.0-44-generic")));
        await systemUpdateService.advanceRuns(now);
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: { state: "COMMITTING", phaseStartedAt: expect.any(Date) },
        });
        expect(mocks.signalNodeWork).toHaveBeenCalledWith("app");
        expect(mocks.restoreEndpoints).not.toHaveBeenCalled();

        mocks.stepFindFirst.mockResolvedValueOnce(
            step({ ...tried, state: "CHECKING", phaseStartedAt: minutesAgo(3) }, silentRuntime("7.0.0-44-generic")),
        );
        await systemUpdateService.advanceRuns(now);
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: {
                state: "RUNNING",
                rollbackReason: `Kernel 7.0.0-44-generic failed Fastploy's check after the restart. ${NO_RUNTIME}`,
                bootIdBefore: "boot-2",
                phaseStartedAt: now,
            },
        });
        expect(mocks.restoreEndpoints).not.toHaveBeenCalled();

        const back = {
            ...tried,
            rollbackReason: `Kernel 7.0.0-44-generic failed Fastploy's check after the restart. ${NO_RUNTIME}`,
        };
        mocks.stepFindFirst.mockResolvedValueOnce(step({ ...back, state: "CHECKING" }, kernels("7.0.0-38-generic")));
        await systemUpdateService.advanceRuns(now);
        expect(mocks.failedCreateMany).toHaveBeenCalledWith({
            data: [{ computeId: "compute-1", release: "7.0.0-44-generic", reason: back.rollbackReason }],
            skipDuplicates: true,
        });
        expect(mocks.restoreEndpoints).toHaveBeenCalledWith("compute-1", "test-bed-2");

        mocks.stepFindFirst.mockResolvedValueOnce(step({ ...back, drained: false, state: "SETTLING" }));
        await systemUpdateService.advanceRuns(now);
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: expect.objectContaining({
                state: "FAILED",
                error: `${back.rollbackReason} The Server went back to kernel 7.0.0-38-generic, and no Server of this Compute will boot 7.0.0-44-generic again.`,
            }),
        });
    });

    it("waits for the Agent's runtime check, and goes back from a kernel on which a container cannot drop privileges", async () => {
        const facts = cleanSecurityReport(now);
        facts.bootId = "boot-2";
        facts.kernel = { running: "7.0.0-44-generic", newestInstalled: "7.0.0-44-generic", installed: [] };
        const capable = {
            securityReport: { facts: securityReportAsJson(facts) },
            agentVersion: "0.64.0",
            capabilities: ["runtime.check"],
        };
        const checking = (probe: Record<string, unknown>) =>
            step(
                {
                    action: "RESTART",
                    state: "CHECKING",
                    drained: true,
                    kernelBefore: "7.0.0-38-generic",
                    kernelTarget: "7.0.0-44-generic",
                    ...probe,
                },
                capable,
            );

        mocks.stepFindFirst.mockResolvedValueOnce(checking({ runtimeCheckedAt: null, runtimeCheckError: null }));
        await systemUpdateService.advanceRuns(now);
        expect(mocks.stepUpdate).not.toHaveBeenCalled();

        mocks.stepFindFirst.mockResolvedValueOnce(
            checking({ runtimeCheckedAt: null, runtimeCheckError: null, phaseStartedAt: minutesAgo(11) }),
        );
        await systemUpdateService.advanceRuns(now);
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: expect.objectContaining({
                state: "FAILED",
                error: "Fastploy's check on the restarted Server did not finish within 10 minutes. Its Agent has not answered the runtime check.",
            }),
        });

        const dropped = "a container could not drop to an unprivileged user";
        mocks.stepFindFirst.mockResolvedValueOnce(
            checking({ runtimeCheckedAt: minutesAgo(0.2), runtimeCheckError: dropped }),
        );
        await systemUpdateService.advanceRuns(now);
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: expect.objectContaining({
                state: "RUNNING",
                rollbackReason: `Kernel 7.0.0-44-generic failed Fastploy's check after the restart. Fastploy's runtime check failed on the restarted Server: ${dropped}`,
            }),
        });

        mocks.stepFindFirst.mockResolvedValueOnce(
            checking({ runtimeCheckedAt: minutesAgo(0.2), runtimeCheckError: null }),
        );
        await systemUpdateService.advanceRuns(now);
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: { state: "COMMITTING", phaseStartedAt: expect.any(Date) },
        });
    });

    it("waits to start while a Fastploy OS update is updating a Server of the Compute", async () => {
        mocks.maintenanceUpdating.mockResolvedValueOnce(true);
        mocks.stepFindFirst.mockResolvedValueOnce(step({ action: "RESTART" }));
        await systemUpdateService.advanceRuns(now);
        expect(mocks.maintenanceUpdating).toHaveBeenCalledWith("compute-1");
        expect(mocks.stepUpdate).not.toHaveBeenCalled();
        expect(mocks.drainStart).not.toHaveBeenCalled();
    });

    it("keeps a Server closed when the check fails and no kernel change can fix it", async () => {
        const silent = { eventCursor: { heartbeatAt: minutesAgo(0.5), runtimeHealthy: false } };
        const failing = { action: "RESTART", state: "CHECKING", drained: true, phaseStartedAt: minutesAgo(3) };
        mocks.stepFindFirst.mockResolvedValueOnce(step({ ...failing, kernelBefore: "7.0.0-38-generic" }, silent));
        await systemUpdateService.advanceRuns(now);
        expect(mocks.restoreEndpoints).not.toHaveBeenCalled();
        expect(mocks.drainStop).not.toHaveBeenCalled();
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: expect.objectContaining({
                state: "FAILED",
                error: `${NO_RUNTIME} Fastploy keeps the Server closed to Apps; a restart that passes the check opens it again.`,
            }),
        });

        mocks.stepFindFirst.mockResolvedValueOnce(
            step(
                { ...failing, rollbackReason: "Kernel 7.0.0-44-generic failed." },
                { ...silent, agentVersion: "0.7.0" },
            ),
        );
        await systemUpdateService.advanceRuns(now);
        expect(mocks.failedCreateMany).not.toHaveBeenCalled();
        expect(mocks.stepUpdate.mock.lastCall?.[0].data.error).toMatch(
            /^Kernel 7.0.0-44-generic failed\. Back on kernel .*, the check failed too, so the kernel may not be the cause: Fastploy's runtime/,
        );

        mocks.stepFindFirst.mockResolvedValueOnce(
            step({ state: "CHECKING", phaseStartedAt: minutesAgo(11) }, { eventCursor: null }),
        );
        await systemUpdateService.advanceRuns(now);
        expect(mocks.stepUpdate.mock.lastCall?.[0].data.error).toBe(
            "Fastploy's check on the restarted Server did not finish within 10 minutes.",
        );
    });

    it("gives a failed Server back to Apps, even when that fails too", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        mocks.restoreEndpoints.mockRejectedValueOnce(new Error("offline"));
        mocks.stepFindFirst.mockResolvedValueOnce(
            step({ state: "RESTARTING", drained: true, phaseStartedAt: minutesAgo(46) }),
        );
        await systemUpdateService.advanceRuns(now);
        expect(mocks.restoreEndpoints).toHaveBeenCalledWith("compute-1", "test-bed-2");
        expect(warn).toHaveBeenCalled();
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: expect.objectContaining({
                state: "FAILED",
                error: "The Server did not come back within 45 minutes.",
            }),
        });
        mocks.stepFindFirst.mockResolvedValueOnce(step({ phaseStartedAt: minutesAgo(31) }));
        await systemUpdateService.advanceRuns(now);
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: expect.objectContaining({ error: "The Server was not ready to start within 30 minutes." }),
        });
        warn.mockRestore();
    });

    it("says what a step waited for when it waited too long", async () => {
        const failedWith = () => mocks.stepUpdate.mock.lastCall?.[0].data.error;
        mocks.stepFindFirst.mockResolvedValueOnce(step({ phaseStartedAt: minutesAgo(31) }, { lastSeenAt: null }));
        await systemUpdateService.advanceRuns(now);
        expect(failedWith()).toBe("The Server was not ready to start within 30 minutes. Its Server Agent is offline.");

        mocks.getServerInfo.mockResolvedValueOnce([
            { name: "test-bed-1", connected: false, roles: ["general"] },
            { name: "test-bed-2", connected: true, roles: ["general"] },
        ]);
        mocks.stepFindFirst.mockResolvedValueOnce(step({ action: "RESTART", phaseStartedAt: minutesAgo(31) }));
        await systemUpdateService.advanceRuns(now);
        expect(failedWith()).toBe(
            "The Server was not ready to start within 30 minutes. test-bed-1 is not connected to serve its Apps.",
        );

        mocks.drainProgress.mockResolvedValueOnce({
            done: false,
            waiting: "Starting web on other Servers before it stops here.",
        });
        mocks.stepFindFirst.mockResolvedValueOnce(step({ action: "RESTART", phaseStartedAt: minutesAgo(31) }));
        await systemUpdateService.advanceRuns(now);
        expect(failedWith()).toBe(
            "The Server was not ready to start within 30 minutes. Starting web on other Servers before it stops here.",
        );

        const restarting = { action: "RESTART", state: "RESTARTING", phaseStartedAt: minutesAgo(46) };
        mocks.stepFindFirst.mockResolvedValueOnce(step({ ...restarting, bootIdBefore: "boot-1" }));
        await systemUpdateService.advanceRuns(now);
        expect(failedWith()).toBe("The Server did not come back within 45 minutes. It has not reported a new boot.");

        mocks.getServerInfo.mockResolvedValueOnce([{ name: "test-bed-2", connected: false, roles: [] }]);
        mocks.stepFindFirst.mockResolvedValueOnce(step(restarting));
        await systemUpdateService.advanceRuns(now);
        expect(failedWith()).toBe("The Server did not come back within 45 minutes. It is not connected.");

        const settling = { action: "RESTART", state: "SETTLING", phaseStartedAt: minutesAgo(46) };
        mocks.replicaCount.mockResolvedValueOnce(2);
        mocks.desiredFor.mockResolvedValueOnce({ revision: "rev-2" });
        mocks.stepFindFirst.mockResolvedValueOnce(step(settling));
        await systemUpdateService.advanceRuns(now);
        expect(failedWith()).toBe(
            "The Server did not start its Apps again within 45 minutes. It has not started its Apps again yet.",
        );
    });

    it("gives a waiting step its 30 minutes from when the step before it finished", async () => {
        // Created with the run 40 minutes ago, behind an install that finished 10 minutes ago.
        mocks.stepFindFirst
            .mockResolvedValueOnce(step({ phaseStartedAt: minutesAgo(40) }))
            .mockResolvedValueOnce({ finishedAt: minutesAgo(10) });
        await systemUpdateService.advanceRuns(now);
        expect(mocks.stepFindFirst).toHaveBeenLastCalledWith({
            where: { runId: "run-1", finishedAt: { not: null } },
            orderBy: { finishedAt: "desc" },
            select: { finishedAt: true },
        });
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: expect.objectContaining({ state: "RUNNING" }),
        });

        // A step finished before this one was created, as in a run started by hand, does not move its start.
        mocks.stepFindFirst
            .mockResolvedValueOnce(step({ phaseStartedAt: minutesAgo(31) }))
            .mockResolvedValueOnce({ finishedAt: minutesAgo(45) });
        await systemUpdateService.advanceRuns(now);
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: expect.objectContaining({ error: "The Server was not ready to start within 30 minutes." }),
        });
    });
});

describe("the Server Agent's side", () => {
    it("offers the running step, as a plain restart when it was only needed", async () => {
        mocks.stepFindFirst.mockResolvedValueOnce(null);
        await expect(systemUpdateService.operationFor("app")).resolves.toBeNull();
        mocks.stepFindFirst.mockResolvedValueOnce(step({ action: "RESTART_IF_NEEDED", state: "RUNNING" }));
        await expect(systemUpdateService.operationFor("app")).resolves.toEqual({ id: "step-1", action: "RESTART" });
        mocks.stepFindFirst.mockResolvedValueOnce(step({ id: "step-2", action: "UPDATE_ALL", state: "RUNNING" }));
        await expect(systemUpdateService.operationFor("app")).resolves.toEqual({ id: "step-2", action: "UPDATE_ALL" });
    });

    it("names the kernel a restart boots once, the one every boot uses meanwhile, and the one to keep", async () => {
        const agent = { agentVersion: "0.7.0" };
        const kernels = { kernelBefore: "7.0.0-38-generic", kernelTarget: "7.0.0-44-generic" };
        mocks.stepFindFirst.mockResolvedValueOnce(step({ action: "RESTART", state: "RUNNING", ...kernels }, agent));
        await expect(systemUpdateService.operationFor("app")).resolves.toEqual({
            id: "step-1",
            action: "RESTART",
            kernel: "7.0.0-44-generic",
            fallbackKernel: "7.0.0-38-generic",
        });
        mocks.stepFindFirst.mockResolvedValueOnce(
            step({ action: "RESTART", state: "RUNNING", ...kernels, kernelBefore: "7.0.0-42-generic" }, agent),
        );
        await expect(systemUpdateService.operationFor("app")).resolves.toMatchObject({
            fallbackKernel: "7.0.0-44-generic",
        });
        mocks.stepFindFirst.mockResolvedValueOnce(
            step({ action: "RESTART", state: "RUNNING", ...kernels, rollbackReason: "failed" }, agent),
        );
        await expect(systemUpdateService.operationFor("app")).resolves.toMatchObject({
            kernel: "7.0.0-38-generic",
            fallbackKernel: "7.0.0-38-generic",
        });
        mocks.stepFindFirst.mockResolvedValueOnce(step({ action: "RESTART", state: "COMMITTING", ...kernels }, agent));
        await expect(systemUpdateService.operationFor("app")).resolves.toEqual({
            id: "step-1",
            action: "SET_BOOT_KERNEL",
            kernel: "7.0.0-44-generic",
        });
        mocks.stepFindFirst.mockResolvedValueOnce(step({ action: "RESTART", state: "RUNNING", ...kernels }));
        await expect(systemUpdateService.operationFor("app")).resolves.toEqual({ id: "step-1", action: "RESTART" });
    });

    it("takes a Server back once it kept its new kernel, and only warns when it could not", async () => {
        mocks.authorize.mockResolvedValue({ id: "app" });
        const committing = {
            ...step({ action: "RESTART", state: "COMMITTING", drained: true, kernelTarget: "7.0.0-44-generic" }),
            run,
        };
        mocks.stepFindFirst.mockResolvedValueOnce(committing);
        await recordOperation("key", { id: "step-1", state: "SUCCEEDED" });
        expect(mocks.restoreEndpoints).toHaveBeenCalledWith("compute-1", "test-bed-2");
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: { state: "SETTLING", drained: false, phaseStartedAt: expect.any(Date) },
        });

        mocks.restoreEndpoints.mockResolvedValue(undefined);
        mocks.stepFindFirst.mockResolvedValueOnce(committing);
        await recordOperation("key", {
            id: "step-1",
            state: "FAILED",
            error: "update-grub failed",
        });
        expect(mocks.stepUpdate.mock.lastCall?.[0].data.error).toBe(
            "The Server passed its check on kernel 7.0.0-44-generic, but could not make it the kernel every boot uses: update-grub failed. It runs 7.0.0-44-generic until its next restart.",
        );
        mocks.authorize.mockReset();
    });

    it("remembers which kernel a restart leaves and which it boots, skipping kernels that failed", async () => {
        const facts = cleanSecurityReport(now);
        facts.kernel = {
            running: "7.0.0-38-generic",
            newestInstalled: "7.0.0-44-generic",
            installed: ["7.0.0-44-generic", "7.0.0-42-generic", "7.0.0-38-generic"],
        };
        mocks.stepFindFirst.mockResolvedValueOnce(
            step({ action: "RESTART" }, { securityReport: { facts: securityReportAsJson(facts) } }),
        );
        await systemUpdateService.advanceRuns(now);
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: expect.objectContaining({
                state: "RUNNING",
                kernelBefore: "7.0.0-38-generic",
                kernelTarget: "7.0.0-44-generic",
            }),
        });

        facts.kernel = {
            ...facts.kernel,
            newestInstalled: "7.0.0-42-generic",
            installed: ["7.0.0-42-generic", "7.0.0-38-generic"],
        };
        facts.restartRequired = { required: true, since: null, packages: ["linux-image-7.0.0-42-generic"] };
        mocks.stepFindFirst.mockResolvedValueOnce(
            step({ action: "RESTART_IF_NEEDED" }, { securityReport: { facts: securityReportAsJson(facts) } }),
        );
        await systemUpdateService.advanceRuns(now);
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: { state: "SKIPPED", finishedAt: now },
        });
    });

    it("skips the kernel that did not boot on this Server until a newer one is installed", async () => {
        const facts = cleanSecurityReport(now);
        facts.kernel = {
            running: "7.0.0-38-generic",
            newestInstalled: "7.0.0-44-generic",
            installed: ["7.0.0-44-generic", "7.0.0-38-generic"],
        };
        facts.restartRequired = { required: true, since: null, packages: ["linux-image-7.0.0-44-generic"] };
        const windowStep = () =>
            step(
                { action: "RESTART_IF_NEEDED" },
                { securityReport: { facts: securityReportAsJson(facts) }, unbootableKernel: "7.0.0-44-generic" },
            );
        mocks.stepFindFirst.mockResolvedValueOnce(windowStep());
        await systemUpdateService.advanceRuns(now);
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: { state: "SKIPPED", finishedAt: now },
        });

        facts.kernel = {
            ...facts.kernel,
            newestInstalled: "7.0.0-45-generic",
            installed: ["7.0.0-45-generic", "7.0.0-44-generic", "7.0.0-38-generic"],
        };
        mocks.stepFindFirst.mockResolvedValueOnce(windowStep());
        await systemUpdateService.advanceRuns(now);
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: expect.objectContaining({ state: "RUNNING", kernelTarget: "7.0.0-45-generic" }),
        });
    });

    it("asks for one runtime check per check of a step once the runtime answers, and keeps the answer only for it", async () => {
        const startedAt = minutesAgo(1);
        const checking = (cursor: { heartbeatAt: Date; runtimeHealthy: boolean } | null) => ({
            id: "step-1",
            phaseStartedAt: startedAt,
            node: { eventCursor: cursor },
        });
        mocks.stepFindFirst.mockResolvedValueOnce(checking({ heartbeatAt: minutesAgo(0.5), runtimeHealthy: true }));
        expect(await systemUpdateService.runtimeCheckFor("app")).toEqual({
            source: `step-1:${startedAt.toISOString()}`,
        });
        expect(mocks.stepFindFirst).toHaveBeenLastCalledWith(
            expect.objectContaining({
                where: { nodeId: "app", state: "CHECKING", runtimeCheckedAt: null, run: { state: "RUNNING" } },
            }),
        );
        for (const cursor of [
            null,
            { heartbeatAt: minutesAgo(2), runtimeHealthy: true },
            { heartbeatAt: minutesAgo(0.5), runtimeHealthy: false },
        ]) {
            mocks.stepFindFirst.mockResolvedValueOnce(checking(cursor));
            expect(await systemUpdateService.runtimeCheckFor("app")).toBeNull();
        }
        mocks.stepFindFirst.mockResolvedValueOnce(null);
        expect(await systemUpdateService.runtimeCheckFor("app")).toBeNull();

        const asked = { id: "step-1", phaseStartedAt: startedAt, run };
        mocks.stepFindFirst.mockResolvedValueOnce(asked);
        await systemUpdateService.recordRuntimeCheck("app", `step-1:${minutesAgo(20).toISOString()}`, null);
        expect(mocks.stepUpdate).not.toHaveBeenCalled();
        expect(mocks.signalSystemUpdate).not.toHaveBeenCalled();

        mocks.stepFindFirst.mockResolvedValueOnce(asked);
        await systemUpdateService.recordRuntimeCheck("app", `step-1:${startedAt.toISOString()}`, "no privilege drop");
        expect(mocks.stepUpdate).toHaveBeenCalledWith({
            where: { id: "step-1" },
            data: { runtimeCheckedAt: expect.any(Date), runtimeCheckError: "no privilege drop" },
        });
        expect(mocks.signalSystemUpdate).toHaveBeenCalledExactlyOnceWith(run.computeId);
    });

    it("records a restart, a finished install and a failed one, and nothing unknown", async () => {
        mocks.authorize.mockResolvedValueOnce(undefined);
        await expect(recordOperation("bad", { id: "step-1", state: "SUCCEEDED" })).resolves.toBe(false);
        mocks.authorize.mockResolvedValue({ id: "app" });
        mocks.stepFindFirst.mockResolvedValueOnce(null);
        await expect(recordOperation("good", { id: "gone", state: "SUCCEEDED" })).resolves.toBe(false);

        const running = () => ({ ...step({ state: "RUNNING" }), run });
        mocks.stepFindFirst.mockResolvedValueOnce(running());
        await recordOperation("good", { id: "step-1", state: "RESTARTING" });
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: { state: "RESTARTING", output: null, phaseStartedAt: expect.any(Date) },
        });
        expect(mocks.stepFindFirst).toHaveBeenLastCalledWith(
            expect.objectContaining({
                where: { id: "step-1", nodeId: "app", state: { in: ["RUNNING", "COMMITTING", "RESTARTING"] } },
            }),
        );

        mocks.stepFindFirst.mockResolvedValueOnce(running());
        await recordOperation("good", {
            id: "step-1",
            state: "SUCCEEDED",
            output: "x".repeat(9_000),
        });
        expect(mocks.stepUpdate.mock.lastCall?.[0].data).toMatchObject({ state: "DONE" });
        expect(mocks.stepUpdate.mock.lastCall?.[0].data.output).toHaveLength(8_192);

        mocks.stepFindFirst.mockResolvedValueOnce(running());
        await expect(
            recordOperation("good", {
                id: "step-1",
                state: "FAILED",
                output: "E: lock",
                error: "exit status 100",
            }),
        ).resolves.toBe(true);
        expect(mocks.stepUpdate).toHaveBeenCalledWith({ where: { id: "step-1" }, data: { output: "E: lock" } });
        expect(mocks.runUpdate).toHaveBeenLastCalledWith({
            where: { id: "run-1" },
            data: { state: "FAILED", lastError: "test-bed-2: exit status 100", finishedAt: expect.any(Date) },
        });

        mocks.stepFindFirst.mockResolvedValueOnce(running());
        await recordOperation("good", { id: "step-1", state: "FAILED" });
        expect(mocks.runUpdate.mock.lastCall?.[0].data.lastError).toBe("test-bed-2: The update failed.");
    });

    it("takes a restart's end from the Agent that came back, and gives the Server its Apps back when it failed", async () => {
        mocks.authorize.mockResolvedValue({ id: "app" });
        const restart = (state: string) => ({ ...step({ action: "RESTART", state, drained: true }), run });
        const back = "The Server restarted on kernel 7.0.0-45-generic.";

        // RESTARTING was lost on the way: the Server is back, which the boot check confirms.
        mocks.stepFindFirst.mockResolvedValueOnce(restart("RUNNING"));
        await recordOperation("good", { id: "step-1", state: "SUCCEEDED", output: back });
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: { state: "RESTARTING", output: back, phaseStartedAt: expect.any(Date) },
        });

        // A restart that went as asked leaves the phase to the boot check, and is told twice without harm.
        mocks.stepUpdate.mockClear();
        mocks.stepUpdateMany.mockClear();
        mocks.stepFindFirst.mockResolvedValueOnce(restart("RESTARTING"));
        await expect(recordOperation("good", { id: "step-1", state: "SUCCEEDED", output: back })).resolves.toBe(true);
        mocks.stepFindFirst.mockResolvedValueOnce(restart("RESTARTING"));
        await recordOperation("good", { id: "step-1", state: "RESTARTING" });
        expect(mocks.stepUpdate.mock.calls).toEqual([[{ where: { id: "step-1" }, data: { output: back } }]]);
        expect(mocks.stepUpdateMany).not.toHaveBeenCalled();

        const wrongKernel =
            "The Server restarted on kernel 7.0.0-44-generic, not on kernel 7.0.0-45-generic, which it was to boot.";
        mocks.stepFindFirst.mockResolvedValueOnce(restart("RESTARTING"));
        await recordOperation("good", { id: "step-1", state: "FAILED", error: wrongKernel });
        expect(mocks.restoreEndpoints).toHaveBeenCalledWith("compute-1", "test-bed-2");
        expect(mocks.drainStop).toHaveBeenCalledWith("compute-1", "app");
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: { state: "FAILED", drained: false, error: wrongKernel, finishedAt: expect.any(Date) },
        });
        expect(mocks.runUpdate).toHaveBeenLastCalledWith({
            where: { id: "run-1" },
            data: { state: "FAILED", lastError: `test-bed-2: ${wrongKernel}`, finishedAt: expect.any(Date) },
        });
    });

    it("records a kernel that did not boot for its Server, and says so plainly", async () => {
        mocks.authorize.mockResolvedValue({ id: "app" });
        mocks.stepFindFirst.mockResolvedValueOnce({
            ...step({ action: "RESTART_IF_NEEDED", state: "RESTARTING", drained: true }),
            run,
        });
        await recordOperation("good", {
            id: "step-1",
            state: "FAILED",
            error: "The Server restarted on kernel 7.0.0-44-generic, not on kernel 7.0.0-45-generic, which it was to boot.",
            unbooted: { kernel: "7.0.0-45-generic", running: "7.0.0-44-generic" },
        });
        const note = "Kernel 7.0.0-45-generic didn't boot on this Server; it keeps running kernel 7.0.0-44-generic.";
        expect(mocks.nodeUpdate).toHaveBeenCalledExactlyOnceWith({
            where: { id: "app" },
            data: { unbootableKernel: "7.0.0-45-generic" },
        });
        expect(mocks.stepUpdate).toHaveBeenLastCalledWith({
            where: { id: "step-1" },
            data: { state: "FAILED", drained: false, error: note, finishedAt: expect.any(Date) },
        });
        expect(mocks.drainStop).toHaveBeenCalledWith("compute-1", "app");
    });

    it("keeps the item of a Server that is away restarting", async () => {
        mocks.stepFindFirst.mockResolvedValueOnce({ id: "step-1" }).mockResolvedValueOnce(null);
        await expect(systemUpdateService.restartingFor("app")).resolves.toEqual({ id: "step-1", action: "RESTART" });
        await expect(systemUpdateService.restartingFor("app")).resolves.toBeNull();
        expect(mocks.stepFindFirst).toHaveBeenCalledWith({
            where: { nodeId: "app", state: "RESTARTING", run: { state: "RUNNING" } },
            select: { id: true },
        });
    });

    it("moves a step once when the same result is told twice, whichever tell comes second", async () => {
        mocks.authorize.mockResolvedValue({ id: "app" });
        const running = { ...step({ state: "RUNNING" }), run };
        mocks.stepFindFirst.mockResolvedValue(running);
        mocks.stepUpdateMany.mockResolvedValue({ count: 0 });
        for (const state of ["RESTARTING", "SUCCEEDED", "FAILED"] as const) {
            await expect(recordOperation("good", { id: "step-1", state })).resolves.toBe(true);
        }
        expect(mocks.stepUpdateMany).toHaveBeenCalledWith({
            where: { id: "step-1", state: "RUNNING", phaseStartedAt: running.phaseStartedAt },
            data: { phaseStartedAt: expect.any(Date) },
        });
        expect(mocks.stepUpdate).not.toHaveBeenCalled();
        expect(mocks.runUpdate).not.toHaveBeenCalled();
    });
});

describe("getView", () => {
    it("shows the settings, the next window, recent runs and the Servers to pick from", async () => {
        mocks.runFindMany.mockResolvedValue([
            {
                id: "run-1",
                trigger: "WINDOW",
                requestedByEmail: null,
                state: "COMPLETED",
                lastError: null,
                createdAt: minutesAgo(10),
                finishedAt: minutesAgo(5),
                steps: [
                    {
                        id: "step-1",
                        action: "RESTART_IF_NEEDED",
                        state: "SKIPPED",
                        error: null,
                        output: null,
                        finishedAt: null,
                        node: { name: "test-bed-2" },
                    },
                ],
            },
        ]);

        const view = await systemUpdateService.getView("compute-1", now);

        expect(view.settings).toEqual(policy);
        expect(view.nextWindow).toBe("2026-10-04T03:00:00.000Z");
        expect(view.serverOptions).toEqual([
            { id: "control", name: "test-bed-1", roles: ["general"] },
            { id: "app", name: "test-bed-2", roles: ["general"] },
        ]);
        expect(view.runs[0]).toEqual({
            id: "run-1",
            trigger: "WINDOW",
            requestedByEmail: null,
            state: "COMPLETED",
            lastError: null,
            createdAt: minutesAgo(10).toISOString(),
            finishedAt: minutesAgo(5).toISOString(),
            steps: [
                {
                    id: "step-1",
                    serverName: "test-bed-2",
                    action: "RESTART_IF_NEEDED",
                    state: "SKIPPED",
                    error: null,
                    output: null,
                    waitingFor: null,
                    finishedAt: null,
                },
            ],
        });

        mocks.getPolicy.mockResolvedValue({ ...policy, automaticRestarts: false, monthlyUpdates: false });
        mocks.runFindMany.mockResolvedValue([]);
        expect((await systemUpdateService.getView("compute-1", now)).nextWindow).toBeNull();
    });

    it("gives each Server its roles from its row", async () => {
        mocks.runFindMany.mockResolvedValue([]);
        mocks.getServerInfo.mockResolvedValueOnce([
            { name: "test-bed-2", connected: true, roles: ["build"] },
            { name: "test-bed-1", connected: true, roles: ["general", "ingress"] },
        ]);
        expect((await systemUpdateService.getView("compute-1", now)).serverOptions).toEqual([
            { id: "control", name: "test-bed-1", roles: ["general", "ingress"] },
            { id: "app", name: "test-bed-2", roles: ["build"] },
        ]);
    });

    it("says which kernel did not boot on a Server while it is still the one a restart would boot", async () => {
        mocks.runFindMany.mockResolvedValue([]);
        const facts = (newest: string) => {
            const report = cleanSecurityReport(now);
            report.kernel = {
                running: "7.0.0-44-generic",
                newestInstalled: newest,
                installed: [newest, "7.0.0-45-generic", "7.0.0-44-generic"],
            };
            return { facts: securityReportAsJson(report) };
        };
        const servers = (newest: string) => [
            { id: "control", name: "test-bed-1", unbootableKernel: null, securityReport: facts(newest) },
            { id: "app", name: "test-bed-2", unbootableKernel: "7.0.0-45-generic", securityReport: facts(newest) },
        ];
        mocks.nodeFindMany.mockResolvedValueOnce(servers("7.0.0-45-generic"));
        const view = await systemUpdateService.getView("compute-1", now);
        expect(view.kernelNotes).toEqual([
            "Kernel 7.0.0-45-generic didn't boot on test-bed-2; it keeps running kernel 7.0.0-44-generic. Restart it to try 7.0.0-45-generic again.",
        ]);
        expect(view.serverOptions).toEqual([
            { id: "control", name: "test-bed-1", roles: ["general"] },
            { id: "app", name: "test-bed-2", roles: ["general"] },
        ]);

        // A newer kernel takes its place.
        mocks.nodeFindMany.mockResolvedValueOnce(servers("7.0.0-46-generic"));
        expect((await systemUpdateService.getView("compute-1", now)).kernelNotes).toEqual([]);
    });
});

describe("sendRestartNotices", () => {
    const noticePolicy = (overrides: Record<string, unknown> = {}) => ({
        computeId: "compute-1",
        restartDay: 0,
        restartHour: 3,
        timeZone: "UTC",
        restartNoticeSentFor: null,
        compute: { name: "Production", organization: { id: "org-1", name: "Northwind" } },
        ...overrides,
    });
    const dayBefore = new Date("2026-09-26T05:00:00Z");

    beforeEach(() => {
        mocks.emailEnabled.mockReturnValue(true);
        mocks.origin.mockReturnValue("https://app.fastploy.com");
        mocks.send.mockResolvedValue(undefined);
        mocks.organizationFindUniqueOrThrow.mockResolvedValue({
            alertEmails: true,
            members: [{ user: { email: "owner@example.com" } }, { user: { email: "admin@example.com" } }],
        });
        mocks.nodeFindMany.mockResolvedValue([
            { name: "test-bed-1", securityReport: { facts: report({ restart: true }) } },
        ]);
    });

    it("emails the owners and admins of a one-Server Compute once, the day before its restart", async () => {
        mocks.policyFindMany.mockResolvedValue([noticePolicy()]);
        mocks.send.mockRejectedValueOnce(new ServiceException("Email delivery failed."));
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

        await systemUpdateService.sendRestartNotices(dayBefore);

        expect(mocks.send.mock.calls.map(([to, { subject }]) => [to, subject])).toEqual([
            ["owner@example.com", "Planned restart: test-bed-1 (Production)"],
            ["admin@example.com", "Planned restart: test-bed-1 (Production)"],
        ]);
        expect(mocks.send.mock.calls[0][1].text).toContain(
            "https://app.fastploy.com/compute/compute-1?tabName=updates",
        );
        expect(mocks.policyUpdate).toHaveBeenCalledWith({
            where: { computeId: "compute-1" },
            data: { restartNoticeSentFor: new Date("2026-09-27T03:00:00Z") },
        });
        expect(warn).toHaveBeenCalled();
        warn.mockRestore();
    });

    it("stays quiet when already sent, too early, with more Servers, without a needed restart, or without email", async () => {
        mocks.policyFindMany.mockResolvedValue([
            noticePolicy({ restartNoticeSentFor: new Date("2026-09-27T03:00:00Z") }),
            noticePolicy({ computeId: "later", restartDay: 3 }),
        ]);
        await systemUpdateService.sendRestartNotices(dayBefore);
        mocks.policyFindMany.mockResolvedValue([noticePolicy()]);
        mocks.nodeFindMany.mockResolvedValueOnce([
            { name: "a", securityReport: { facts: report({ restart: true }) } },
            { name: "b", securityReport: null },
        ]);
        await systemUpdateService.sendRestartNotices(dayBefore);
        mocks.nodeFindMany.mockResolvedValueOnce([{ name: "a", securityReport: { facts: report() } }]);
        await systemUpdateService.sendRestartNotices(dayBefore);
        expect(mocks.policyUpdate).not.toHaveBeenCalled();

        mocks.emailEnabled.mockReturnValue(false);
        await systemUpdateService.sendRestartNotices(dayBefore);
        mocks.emailEnabled.mockReturnValue(true);
        mocks.origin.mockReturnValue(undefined);
        mocks.organizationFindUniqueOrThrow.mockResolvedValueOnce({ alertEmails: false, members: [] });
        await systemUpdateService.sendRestartNotices(dayBefore);
        expect(mocks.send).not.toHaveBeenCalled();
        expect(mocks.policyUpdate).toHaveBeenCalledTimes(2);
    });
});
