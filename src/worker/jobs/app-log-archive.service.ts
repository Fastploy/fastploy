import { createWriteStream } from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { create } from "tar";
import dataAccess from "@/server/adapters/db.client";
import appLogsService from "@/server/apps/app-logs.service";
import runtimeClient, { formatLogEntry, type ReplicaTarget } from "@/server/runtime/runtime-client";
import { PathUtils } from "@/server/utils/path.utils";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import scheduleService from "./schedule.service";

const fileExists = (pathName: string) =>
    fsPromises.access(pathName).then(
        () => true,
        () => false,
    );

class AppLogArchiveService {
    configureCronJobs() {
        scheduleService.scheduleJob("daily-logs-to-file", "10 0 * * *", async () => {
            await this.backupLogsForAllRunningAppsForYesterday();
            await appLogsService.deleteOldAppLogs();
        });
    }

    async backupLogsForAllRunningAppsForYesterday() {
        const yesterday = new Date();
        yesterday.setDate(yesterday.getDate() - 1);
        await this.writeLogsToDiskForAllRunningApps(yesterday);
    }

    async writeLogsToDiskForAllRunningApps(date?: Date) {
        const apps = await dataAccess.client.app.findMany();
        await mapConcurrent(apps, 4, async (app) => {
            try {
                await this.writeAppLogsToDiskForApp(app.id, date);
            } catch (error) {
                console.error(`Error writing logs to disk for app ${app.id}`, error);
            }
        });
    }

    async writeAppLogsToDiskForApp(appId: string, date?: Date) {
        const startOfDay = date ?? new Date();
        startOfDay.setHours(0, 0, 0, 0);
        const replicas = await runtimeClient.liveReplicas(appId);
        if (replicas.length === 0) return;
        await fsPromises.mkdir(PathUtils.appLogsFolder(appId), { recursive: true });

        const written = await mapConcurrent(replicas, 4, async (replica) => {
            try {
                return await this.writeLogsToFileForReplica(replica, startOfDay);
            } catch (error) {
                console.error(`The logs of Replica ${replica.id} of App ${appId} were not written:`, error);
                return undefined;
            }
        });
        const logPathsWritten = written.filter((logPath) => logPath !== undefined);
        const logFilePath = PathUtils.appLogsFile(appId, startOfDay);
        await fsPromises.rm(logFilePath, { force: true });
        if (logPathsWritten.length === 0) return;

        await create({ gzip: true, file: logFilePath, cwd: PathUtils.appLogsFolder(appId) }, logPathsWritten);
        if (!(await fileExists(logFilePath))) {
            throw new Error(`Error creating tar file for logs of app ${appId} on path ${logFilePath}`);
        }
        for (const logPath of logPathsWritten) {
            await fsPromises.rm(path.join(PathUtils.appLogsFolder(appId), logPath), { force: true });
        }
        return { appId, date: startOfDay };
    }

    /** Written beside the archive as `<day>_<replica>.log`. */
    private async writeLogsToFileForReplica(replica: ReplicaTarget, startOfDay: Date) {
        const name = `${startOfDay.toISOString().split("T")[0]}_${replica.replicaId}.log`;
        const textLogFilePath = path.join(PathUtils.appLogsFolder(replica.appId), name);
        await fsPromises.rm(textLogFilePath, { force: true });
        const lines = Readable.from(
            (async function* () {
                for await (const entry of runtimeClient.logs(replica, { since: startOfDay.toISOString() }))
                    yield formatLogEntry(entry);
            })(),
        );
        try {
            await pipeline(lines, createWriteStream(textLogFilePath, { mode: 0o600 }));
        } catch (error) {
            await fsPromises.rm(textLogFilePath, { force: true });
            throw error;
        }
        return name;
    }
}

const appLogArchiveService = new AppLogArchiveService();
export default appLogArchiveService;
