const markAlive = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("./liveness", () => ({ markAlive }));

import { tryHoldLock } from "@/server/utils/pg-lock.utils";
import { WorkerLeadership } from "./leader";

function heldLock() {
    const connection = new AbortController();
    return {
        lost: connection.signal,
        release: vi.fn(async () => undefined),
        breakConnection: () => connection.abort(new Error("terminated")),
    };
}

const done = async () => undefined;

describe("WorkerLeadership", () => {
    beforeEach(() => {
        vi.mocked(tryHoldLock).mockReset();
        markAlive.mockClear();
        vi.useFakeTimers();
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        vi.spyOn(console, "error").mockImplementation(() => undefined);
    });
    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("leads once it holds the worker lock, in Fastploy's own lock namespace", async () => {
        vi.mocked(tryHoldLock).mockResolvedValueOnce(heldLock());
        const lead = vi.fn(done);
        const leadership = new WorkerLeadership(lead, vi.fn(done));

        leadership.start();

        await vi.waitFor(() => expect(lead).toHaveBeenCalledOnce());
        expect(tryHoldLock).toHaveBeenCalledWith("worker");
        expect(leadership.active).toBe(true);
    });

    it("waits as a standby while another worker holds the lock, and tries every 5 seconds", async () => {
        vi.mocked(tryHoldLock)
            .mockResolvedValueOnce(undefined)
            .mockResolvedValueOnce(undefined)
            .mockResolvedValue(heldLock());
        const lead = vi.fn(done);
        const leadership = new WorkerLeadership(lead, vi.fn(done));

        leadership.start();
        await vi.advanceTimersByTimeAsync(4_999);
        expect(tryHoldLock).toHaveBeenCalledTimes(1);
        expect(lead).not.toHaveBeenCalled();
        expect(console.log).toHaveBeenCalledWith(
            "[Worker] Another worker is active, or none can be; waiting as a standby.",
        );

        // A standby PostgreSQL answers is alive: its container stays healthy while it waits.
        expect(markAlive).toHaveBeenCalledOnce();

        await vi.advanceTimersByTimeAsync(5_001);
        expect(lead).toHaveBeenCalledOnce();
        expect(leadership.active).toBe(true);
        expect(markAlive).toHaveBeenCalledTimes(2);
    });

    it("in the API's process, stops the jobs and waits for its start before it gives the lock up and leads again", async () => {
        const first = heldLock();
        vi.mocked(tryHoldLock).mockResolvedValueOnce(first).mockResolvedValueOnce(heldLock());
        const starting = Promise.withResolvers<void>();
        const lead = vi.fn().mockReturnValueOnce(starting.promise).mockResolvedValue(undefined);
        const stepDown = vi.fn(done);
        const exit = vi.fn();
        const leadership = new WorkerLeadership(lead, stepDown, { exit });
        leadership.start();
        await vi.waitFor(() => expect(lead).toHaveBeenCalledOnce());

        first.breakConnection();
        await vi.advanceTimersByTimeAsync(1_000);
        // The start under way ends first.
        expect(stepDown).not.toHaveBeenCalled();
        starting.resolve();

        await vi.waitFor(() => expect(stepDown).toHaveBeenCalledOnce());
        expect(stepDown).toHaveBeenCalledBefore(first.release);
        expect(leadership.active).toBe(false);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(lead).toHaveBeenCalledTimes(2);
        expect(exit).not.toHaveBeenCalled();
    });

    it("in a worker process alone, exits at once when the lock is lost, so nothing of it runs on", async () => {
        const lock = heldLock();
        vi.mocked(tryHoldLock).mockResolvedValueOnce(lock);
        const lead = vi.fn(done);
        const stepDown = vi.fn(done);
        const exit = vi.fn();
        const leadership = new WorkerLeadership(lead, stepDown, { exitOnLoss: true, exit });
        leadership.start();
        await vi.waitFor(() => expect(lead).toHaveBeenCalledOnce());

        lock.breakConnection();

        expect(exit).toHaveBeenCalledWith(1);
        expect(stepDown).not.toHaveBeenCalled();
    });

    it("gives the lock up and tries again when the worker fails to start, and exits after five failures", async () => {
        const locks = Array.from({ length: 5 }, heldLock);
        for (const lock of locks) vi.mocked(tryHoldLock).mockResolvedValueOnce(lock);
        const stepDown = vi.fn(done);
        const exit = vi.fn();
        const leadership = new WorkerLeadership(vi.fn().mockRejectedValue(new Error("database down")), stepDown, {
            exit,
        });

        leadership.start();
        await vi.waitFor(() => expect(locks[0]?.release).toHaveBeenCalledOnce());
        expect(stepDown).toHaveBeenCalledOnce();
        expect(exit).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(4 * 5_000);

        expect(tryHoldLock).toHaveBeenCalledTimes(5);
        expect(exit).toHaveBeenCalledWith(1);
    });

    it("keeps trying when PostgreSQL cannot be asked", async () => {
        vi.mocked(tryHoldLock).mockRejectedValueOnce(new Error("connection refused")).mockResolvedValue(undefined);
        const leadership = new WorkerLeadership(vi.fn(), vi.fn());

        leadership.start();
        await vi.advanceTimersByTimeAsync(5_000);

        expect(console.error).toHaveBeenCalledWith(
            "[Worker] Could not ask PostgreSQL for the worker lock.",
            new Error("connection refused"),
        );
        expect(tryHoldLock).toHaveBeenCalledTimes(2);
        // Only the turn PostgreSQL answered counts as alive.
        expect(markAlive).toHaveBeenCalledOnce();
        await leadership.stop();
    });

    it("stops within seconds when shut down during a start that hangs, releases the lock, and tries no more", async () => {
        const lock = heldLock();
        vi.mocked(tryHoldLock).mockResolvedValueOnce(lock);
        const lead = vi.fn(() => new Promise<void>(() => undefined));
        const stepDown = vi.fn(done);
        const leadership = new WorkerLeadership(lead, stepDown);
        leadership.start();
        await vi.waitFor(() => expect(lead).toHaveBeenCalledOnce());

        const stopping = leadership.stop();
        await vi.advanceTimersByTimeAsync(5_000);
        await stopping;

        expect(stepDown).toHaveBeenCalledOnce();
        expect(lock.release).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(tryHoldLock).toHaveBeenCalledTimes(1);
    });
});
