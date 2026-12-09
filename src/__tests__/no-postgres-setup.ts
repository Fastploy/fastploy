/**
 * Unit and DOM tests never reach PostgreSQL. Advisory locks and leases become locks of this test's process, one
 * holder per key at a time as PostgreSQL would allow, and signals between processes record what they would send: a
 * spec asserts a signal with `expect(someSignal.publish).toHaveBeenCalledWith(...)`. A lease's fenced write runs
 * on the spec's mocked database client. The integration suites (`src/__tests__/integration`) run them all against
 * a real server.
 */
const locks = vi.hoisted(() => {
    const tails = new Map<string, Promise<unknown>>();
    const held = (key: string, work: (signal: AbortSignal) => Promise<unknown>) => {
        const run = () => work(new AbortController().signal);
        const turn = (tails.get(key) ?? Promise.resolve()).then(run, run);
        tails.set(key, turn);
        const forget = () => {
            if (tails.get(key) === turn) tails.delete(key);
        };
        turn.then(forget, forget);
        return turn;
    };
    return { tails, held };
});

vi.mock("@/server/utils/lease.utils", () => {
    type Work = (lease: { signal: AbortSignal; fenced: (write: (tx: unknown) => unknown) => unknown }) => unknown;
    const leased = (work: Work) => async (signal: AbortSignal) => {
        const fenced = async (write: (tx: unknown) => unknown) => {
            const { default: dataAccess } = await import("@/server/adapters/db.client");
            return write(dataAccess.client);
        };
        return work({ signal, fenced });
    };
    return {
        withLease: vi.fn((key: string, work: Work) => locks.held(key, leased(work))),
        tryWithLease: vi.fn(async (key: string, work: Work) => {
            if (locks.tails.has(key)) return { held: false };
            return { held: true, value: await locks.held(key, leased(work)) };
        }),
    };
});

vi.mock("@/server/utils/pg-lock.utils", async (importOriginal) => {
    const { LockLostError, MAX_LOCK_CONNECTIONS } =
        await importOriginal<typeof import("@/server/utils/pg-lock.utils")>();
    const { tails, held } = locks;
    return {
        LockLostError,
        MAX_LOCK_CONNECTIONS,
        withSessionLock: vi.fn(held),
        withTransactionLock: vi.fn(held),
        tryWithSessionLock: vi.fn(async (key: string, work: (signal: AbortSignal) => Promise<unknown>) => {
            if (tails.has(key)) return { held: false };
            return { held: true, value: await held(key, work) };
        }),
        tryHoldLock: vi.fn(async () => ({ lost: new AbortController().signal, release: vi.fn(async () => undefined) })),
    };
});

vi.mock("@/server/signals/notify", async (importOriginal) => {
    const { truncateToBytes } = await importOriginal<typeof import("@/server/signals/notify")>();
    return {
        truncateToBytes,
        defineSignal: (channel: string) => ({
            channel,
            publish: vi.fn(async () => undefined),
            listen: vi.fn(async () => async () => undefined),
        }),
        listenReconnects: () => 0,
        closeListenConnection: vi.fn(async () => undefined),
    };
});
