const IDLE_FROM_MS = 60_000;

/**
 * Until when a restored Continuous PostgreSQL holds every write, and when its last one was made where the database had
 * been idle since, so that old data does not look like missing data.
 */
export function restoredData<T extends Date | string>(restore: { recoveredAt?: T | null; completeUntil?: T | null }) {
    const { recoveredAt } = restore;
    const until = restore.completeUntil ?? recoveredAt;
    if (!until || !recoveredAt) return { until, lastWrite: undefined };
    const idle = new Date(until).getTime() - new Date(recoveredAt).getTime() >= IDLE_FROM_MS;
    return { until, lastWrite: idle ? recoveredAt : undefined };
}
