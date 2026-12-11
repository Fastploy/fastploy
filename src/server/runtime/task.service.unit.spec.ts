const mocks = vi.hoisted(() => ({
    db: {
        task: { findUnique: vi.fn(), findMany: vi.fn(), updateMany: vi.fn(), findUniqueOrThrow: vi.fn() },
    },
    publish: vi.fn(),
    signal: vi.fn(),
}));

vi.mock("@/server/adapters/db.client", () => ({ default: { client: mocks.db } }));
vi.mock("@/server/compute/node-work-signal.utils", () => ({ signalNodeWork: mocks.signal }));
vi.mock("./net-config.service", () => ({ default: { publish: mocks.publish } }));

import taskService, { keepOutputEnd, TASK_OUTPUT_BYTES } from "./task.service";

const created = new Date("2026-12-07T10:00:00Z");

beforeEach(() => vi.resetAllMocks());

describe("keepOutputEnd", () => {
    it("keeps short output whole, and only the whole last lines of long output", () => {
        expect(keepOutputEnd("a\nb\n")).toEqual({ output: "a\nb\n", outputTruncated: false });
        // PostgreSQL's text can't hold what a program may print.
        expect(keepOutputEnd("a\0b\n")).toEqual({ output: "ab\n", outputTruncated: false });
        const line = `${"x".repeat(1023)}\n`;
        const { output, outputTruncated } = keepOutputEnd(`head\n${line.repeat(600)}`);
        expect(outputTruncated).toBe(true);
        expect(Buffer.byteLength(output)).toBeLessThanOrEqual(TASK_OUTPUT_BYTES);
        expect(output.startsWith("x")).toBe(true);
    });
});

describe("taskService.workFor", () => {
    it("runs each task that has not ended, and cancels those someone cancelled or whose App is gone", async () => {
        const cancelledAt = new Date("2026-12-07T10:05:00Z");
        mocks.db.task.findMany.mockResolvedValue([
            { id: "t1", appId: "web", payload: { id: "t1" }, createdAt: created, cancelRequestedAt: null },
            { id: "t2", appId: "web", payload: { id: "t2" }, createdAt: created, cancelRequestedAt: cancelledAt },
            { id: "t3", appId: null, payload: { id: "t3" }, createdAt: created, cancelRequestedAt: null },
        ]);
        const now = new Date("2026-12-07T11:00:00Z");

        const { runs, cancels } = await taskService.workFor("s1", now);

        expect(runs.map(({ source, deadline }) => [source, deadline])).toEqual([
            ["t1", new Date("2026-12-07T10:15:00Z")],
            ["t2", new Date("2026-12-07T10:15:00Z")],
            ["t3", new Date("2026-12-07T10:15:00Z")],
        ]);
        expect(runs.map(({ cancelled }) => cancelled)).toEqual([false, true, false]);
        expect(cancels).toEqual([
            { source: "t2", payload: { id: "t2" }, deadline: new Date("2026-12-08T10:05:00Z") },
            { source: "t3", payload: { id: "t3" }, deadline: new Date("2026-12-08T11:00:00Z") },
        ]);
    });
});

describe("taskService records", () => {
    const data = {
        address: "10.42.0.9",
        exitCode: null,
        oomKilled: false,
        timedOut: false,
        cancelled: false,
        fenced: false,
    };

    it("records a started task's address and publishes the Compute's network", async () => {
        mocks.db.task.updateMany.mockResolvedValue({ count: 1 });
        mocks.db.task.findUnique.mockResolvedValue({ server: { containerSubnet: "10.42.0.0/23", computeId: "c1" } });
        await taskService.recordStarted("t1", data);
        expect(mocks.db.task.updateMany).toHaveBeenCalledWith({
            where: { id: "t1", finishedAt: null },
            data: { state: "RUNNING", address: "10.42.0.9", startedAt: expect.any(Date) },
        });
        expect(mocks.publish).toHaveBeenCalledWith("c1");
    });

    it("records an end once, with what the Agent said, and drops the address", async () => {
        mocks.db.task.findUnique.mockResolvedValue({ address: "10.42.0.9", server: { computeId: "c1" } });
        mocks.db.task.updateMany.mockResolvedValue({ count: 1 });
        mocks.db.task.findUniqueOrThrow.mockResolvedValue({ id: "t1" });
        const end = {
            state: "FAILED" as const,
            error: null,
            output: null,
            data: { ...data, exitCode: 137, oomKilled: true },
        };

        await expect(taskService.recordEnd("t1", end)).resolves.toEqual({ id: "t1" });
        expect(mocks.db.task.updateMany.mock.calls[0][0].data).toMatchObject({
            state: "FAILED",
            address: null,
            exitCode: 137,
            oomKilled: true,
            error: "The task failed.",
        });
        expect(mocks.publish).toHaveBeenCalledWith("c1");

        mocks.db.task.updateMany.mockResolvedValue({ count: 0 });
        await expect(taskService.recordEnd("t1", { ...end, data: "unreadable" })).resolves.toBeUndefined();
    });

    it("asks a running task's Server to cancel it, once", async () => {
        mocks.db.task.updateMany.mockResolvedValue({ count: 1 });
        mocks.db.task.findUnique.mockResolvedValue({ serverId: "s1" });
        await taskService.cancel("t1");
        expect(mocks.signal).toHaveBeenCalledWith("s1");

        mocks.db.task.updateMany.mockResolvedValue({ count: 0 });
        await taskService.cancel("t1");
        expect(mocks.signal).toHaveBeenCalledTimes(1);
    });
});
