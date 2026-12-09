import { withDeadline } from "./deadline.utils";
import { withTransactionLock } from "./pg-lock.utils";

/** Longer than any registry change or build start takes; a task that hangs past it no longer holds its key. */
const TURN_DEADLINE_MS = 10 * 60_000;

/**
 * A failed or hung task does not stop the next one: its caller gets an error at the deadline. With `lockPrefix`, each
 * turn also holds a PostgreSQL advisory lock on `<lockPrefix>:<key>`, so the API and the worker take turns too; the
 * queue keeps one process to one lock connection per key.
 */
export class KeyedQueue {
    private readonly tails = new Map<string, Promise<unknown>>();

    constructor(private readonly lockPrefix?: string) {}

    /** `task` gets a signal that aborts once the turn's PostgreSQL lock is lost; then the turn fails too. */
    run<T>(key: string, task: (signal: AbortSignal) => Promise<T>): Promise<T> {
        const bounded = (signal: AbortSignal) =>
            withDeadline(
                Promise.resolve().then(() => task(signal)),
                TURN_DEADLINE_MS,
                "This did not finish within 10 minutes. Try again.",
            );
        const prefix = this.lockPrefix;
        const turn =
            prefix === undefined
                ? () => bounded(new AbortController().signal)
                : () => withTransactionLock(`${prefix}:${key}`, bounded);
        const next = (this.tails.get(key) ?? Promise.resolve()).then(turn, turn);
        this.tails.set(key, next);
        const forget = () => {
            if (this.tails.get(key) === next) this.tails.delete(key);
        };
        next.then(forget, forget);
        return next;
    }
}
