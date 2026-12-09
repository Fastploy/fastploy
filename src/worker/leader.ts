import { withDeadline } from "@/server/utils/deadline.utils";
import { tryHoldLock } from "@/server/utils/pg-lock.utils";
import { markAlive } from "./liveness";

/** The lock the active worker holds: `pg_try_advisory_lock(hashtext('fastploy'), hashtext('worker'))`. */
const LEADER_LOCK = "worker";
const RETRY_MS = 5_000;
/** So its supervisor starts a fresh one. */
const MAX_FAILED_STARTS = 5;
/** How long giving the lead up may wait for a start under way and for the jobs to stop, when shutting down. */
const STOP_DEADLINE_MS = 5_000;
/** The same after losing the lock, when the jobs must have stopped before this process may lead again. */
const LOSS_DEADLINE_MS = 2 * 60_000;

type Lock = NonNullable<Awaited<ReturnType<typeof tryHoldLock>>>;

type Options = {
    /** Exit the process when the lock is lost, rather than stop the jobs and lead again: `FP_ROLE=worker`. */
    exitOnLoss?: boolean;
    retryMs?: number;
    exit?: (code: number) => void;
};

/**
 * A standby tries again every 5 seconds. Losing the lock's connection means another worker may already lead: a worker
 * process alone exits at once; the API's process stops the jobs, waits for those under way, then tries again. Work that
 * outlasts that, such as a Stack deployment or a Volume move, holds a lock of its own.
 */
export class WorkerLeadership {
    private lock?: Lock;
    private leading?: Promise<void>;
    private retryTimer?: ReturnType<typeof setTimeout>;
    private stopped = false;
    private waitingNoted = false;
    private failedStarts = 0;
    private readonly retryMs: number;
    private readonly exit: (code: number) => void;

    constructor(
        private readonly lead: () => Promise<void>,
        private readonly stepDown: () => Promise<void>,
        private readonly options: Options = {},
    ) {
        this.retryMs = options.retryMs ?? RETRY_MS;
        this.exit = options.exit ?? ((code) => process.exit(code));
    }

    get active(): boolean {
        return this.lock !== undefined;
    }

    /** Does not wait for it. */
    start(): void {
        this.stopped = false;
        void this.attempt();
    }

    /** Within a few seconds. */
    async stop(): Promise<void> {
        this.stopped = true;
        clearTimeout(this.retryTimer);
        await this.lose(STOP_DEADLINE_MS);
    }

    private async attempt(): Promise<void> {
        this.retryTimer = undefined;
        if (this.stopped) return;
        const lock = await tryHoldLock(LEADER_LOCK).then(
            async (held) => {
                // A standby that PostgreSQL answered is alive too: its container stays healthy while it waits.
                if (!held) await markAlive();
                return held;
            },
            (error: unknown) => {
                console.error("[Worker] Could not ask PostgreSQL for the worker lock.", error);
                return undefined;
            },
        );
        if (!lock) {
            if (!this.waitingNoted)
                console.log("[Worker] Another worker is active, or none can be; waiting as a standby.");
            this.waitingNoted = true;
            return this.retry();
        }
        if (this.stopped) return lock.release();
        this.lock = lock;
        this.waitingNoted = false;
        console.log("[Worker] This worker is the active one.");
        lock.lost.addEventListener("abort", () => this.lost(lock.lost.reason), { once: true });
        this.leading = this.lead().then(
            () => {
                this.failedStarts = 0;
            },
            async (error: unknown) => {
                this.failedStarts += 1;
                this.leading = undefined;
                await this.lose(LOSS_DEADLINE_MS);
                if (this.failedStarts >= MAX_FAILED_STARTS) {
                    console.error(`[Worker] The worker failed to start ${this.failedStarts} times; exiting.`, error);
                    return this.exit(1);
                }
                console.error("[Worker] The worker failed to start; trying again.", error);
                this.retry();
            },
        );
        await this.leading;
    }

    private lost(reason: unknown) {
        if (this.options.exitOnLoss) {
            console.error("[Worker] Lost the worker lock; exiting, so nothing of this worker runs on.", reason);
            return this.exit(1);
        }
        console.error("[Worker] Lost the worker lock; stopping the jobs before leading again.", reason);
        void this.lose(LOSS_DEADLINE_MS).then(() => this.retry());
    }

    /** Each step within `deadlineMs`. */
    private async lose(deadlineMs: number): Promise<void> {
        const lock = this.lock;
        if (!lock) return;
        this.lock = undefined;
        const within = (work: Promise<unknown> | undefined, what: string) =>
            withDeadline(Promise.resolve(work), deadlineMs, `${what} took over ${deadlineMs / 1000} s.`).catch(
                (error: unknown) => console.error(`[Worker] ${what} failed.`, error),
            );
        await within(this.leading, "Waiting for the worker's start");
        await within(this.stepDown(), "Stopping the jobs");
        await within(lock.release(), "Releasing the worker lock");
    }

    private retry() {
        if (this.stopped || this.retryTimer) return;
        this.retryTimer = setTimeout(() => void this.attempt(), this.retryMs);
    }
}
