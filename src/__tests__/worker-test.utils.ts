import { afterAll, beforeAll } from "vitest";
import { closeListenConnection } from "@/server/signals/notify";
import { listenForSignals } from "@/worker/signals";

/**
 * Has this test's process answer the worker's signals, as the worker does in production: rollouts are followed,
 * queued Stack deployments and operations run, and so on. Call it in a `describe` after `createPrismaTestContext`,
 * whose database it listens on.
 */
export function listenAsTheWorker() {
    let stop: (() => Promise<void>) | undefined;
    beforeAll(async () => {
        stop = await listenForSignals();
    });
    afterAll(async () => {
        await stop?.();
        await closeListenConnection();
    });
}
