import { mapConcurrent } from "@/shared/utils/concurrency.utils";

/**
 * A worker's pass serves every organization, so what fails in it is logged with `failure` and stops neither its other
 * steps nor its other items; the next pass takes it up again.
 */
async function attempt(failure: string, run: () => unknown) {
    try {
        await run();
    } catch (error) {
        console.error(`${failure} The next pass tries again.`, error);
    }
}

/** One after the other, each named by what to log when it fails. */
export async function runSteps(steps: Record<string, () => unknown>): Promise<void> {
    for (const [failure, run] of Object.entries(steps)) await attempt(failure, run);
}

export async function eachApart<T>(
    items: readonly T[],
    limit: number,
    failure: (item: T) => string,
    task: (item: T) => unknown,
): Promise<void> {
    await mapConcurrent(items, limit, (item) => attempt(failure(item), () => task(item)));
}
