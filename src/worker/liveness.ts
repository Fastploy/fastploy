import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Touched after each heartbeat as the active worker, and after each standby turn; older than a minute, the process
 * stopped working with PostgreSQL. Whether a worker is active, and how its jobs do, is `/api/health`'s.
 */
export const LIVENESS_FILE = path.join(tmpdir(), "fastploy-worker-alive");

/** Never fails: a health check that cannot read it fails instead. */
export async function markAlive(file = LIVENESS_FILE): Promise<void> {
    await writeFile(file, new Date().toISOString()).catch((error: unknown) =>
        console.warn("[Worker] Could not record that the worker is alive.", error),
    );
}
