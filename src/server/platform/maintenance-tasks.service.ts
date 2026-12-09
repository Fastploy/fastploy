import { glob, rm, stat } from "node:fs/promises";
import path from "node:path";
import { PathUtils } from "../utils/path.utils";

/** The worker's daily maintenance runs them too. */
class MaintenanceTasksService {
    /**
     * Each operation works in its own entry of a temp-root folder and removes it when it ends, so only what a stopped
     * control plane left behind gets old.
     */
    async deleteTempFiles(olderThanMs = 0) {
        const before = Date.now() - olderThanMs;
        for await (const name of glob("*/*", { cwd: PathUtils.tempDataRoot })) {
            const entry = path.join(PathUtils.tempDataRoot, name);
            const changed = (await stat(entry).catch(() => undefined))?.mtimeMs;
            if (changed !== undefined && changed <= before) await rm(entry, { recursive: true, force: true });
        }
    }
}

const maintenanceTasksService = new MaintenanceTasksService();
export default maintenanceTasksService;
