/**
 * Maps `items` through `task` with at most `limit` tasks running at once and returns the results in input order.
 * After a task fails no new task starts; the first failure rejects the call once running tasks settle.
 */
export async function mapConcurrent<T, R>(
    items: readonly T[],
    limit: number,
    task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
    const results = new Array<R>(items.length);
    let next = 0;
    const worker = async (): Promise<void> => {
        const index = next++;
        if (index >= items.length) return;
        try {
            results[index] = await task(items[index], index);
        } catch (error) {
            next = items.length;
            throw error;
        }
        return worker();
    };
    const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker);
    const settled = await Promise.allSettled(workers);
    const failure = settled.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
    return results;
}
