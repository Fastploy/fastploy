import fsPromises from "node:fs/promises";
import path from "node:path";
import type { AppLogEntryModel } from "@/shared/model/app-tail-log-entry";
import runtimeClient from "../runtime/runtime-client";
import { PathUtils } from "../utils/path.utils";

const LOG_DAYS_THRESHOLD = 20;

/** The worker writes the archives; requests read and delete them. */
class AppLogsService {
    async deleteAllLogsForApp(appId: string) {
        await fsPromises.rm(PathUtils.appLogsFolder(appId), { recursive: true, force: true });
    }

    async deleteLogsForMissingApps(existingAppIds: ReadonlySet<string>) {
        const entries = await fsPromises.readdir(PathUtils.persistedLogsPath).catch(() => []);
        for (const entry of entries) {
            if (existingAppIds.has(entry)) continue;
            await fsPromises.rm(PathUtils.appLogsFolder(entry), { recursive: true, force: true });
        }
    }

    /**
     * A client following the logs passes `after`, so nothing is skipped however much a Replica prints between two
     * polls. A Replica taken out in the last minutes is read too, so its last lines show. A Replica whose Server cannot be
     * reached reads as no lines.
     */
    async getCurrentLogs(
        appId: string,
        lines = 200,
        sinceTime?: string,
        after?: Record<string, string>,
    ): Promise<AppLogEntryModel[]> {
        const replicas = await runtimeClient.loggedReplicas(appId);
        return Promise.all(
            replicas.map(async (replica) => ({
                replica: replica.replicaId,
                logs: await runtimeClient
                    .logText(replica, {
                        tail: after ? undefined : lines,
                        since: after?.[replica.replicaId] ?? sinceTime,
                    })
                    .catch((error: unknown) => {
                        console.warn(`The logs of Replica ${replica.replicaId} could not be read:`, error);
                        return "";
                    }),
            })),
        );
    }

    async deleteOldAppLogs() {
        const itemsInFolder = await fsPromises.readdir(PathUtils.persistedLogsPath);
        const logFolders = await Promise.all(
            itemsInFolder.map(async (item) => {
                const stat = await fsPromises.stat(PathUtils.appLogsFolder(item));
                if (stat.isDirectory()) return item;
                await fsPromises.rm(PathUtils.appLogsFolder(item), { force: true });
                return undefined;
            }),
        );
        const oldest = Date.now() - LOG_DAYS_THRESHOLD * 24 * 60 * 60 * 1000;
        for (const logFolder of logFolders.filter((folder) => folder !== undefined)) {
            const logsInFolder = await fsPromises.readdir(PathUtils.appLogsFolder(logFolder));
            for (const logFile of logsInFolder) {
                const fullLogFilePath = path.join(PathUtils.appLogsFolder(logFolder), logFile);
                const stat = await fsPromises.stat(fullLogFilePath);
                if (stat.mtimeMs < oldest) await fsPromises.rm(fullLogFilePath, { recursive: true, force: true });
            }
        }
    }
}

const appLogsService = new AppLogsService();
export default appLogsService;
