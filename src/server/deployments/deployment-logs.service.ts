import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import { PathUtils } from "../utils/path.utils";
import {
    isLogKept,
    KEPT_LOG_DEPLOYMENTS,
    LOG_NOT_KEPT,
    type LogRetentionFacts,
} from "./deployment-log-retention.utils";

const UNOWNED_LOG_RETENTION_MS = 24 * 60 * 60 * 1000;
const FILE_CONCURRENCY = 8;
const fileExists = (pathName: string) =>
    fsPromises.access(pathName).then(
        () => true,
        () => false,
    );

/**
 * What one answer carries of a log, from its end: a build can print for hours. The dashboard streams the whole file.
 */
const MAX_READ_BYTES = 32 * 1024 * 1024;

async function endOfLog(logFilePath: string) {
    const file = await fsPromises.open(logFilePath);
    try {
        const { size } = await file.stat();
        if (size <= MAX_READ_BYTES) return await file.readFile("utf-8");
        const { buffer, bytesRead } = await file.read(
            Buffer.allocUnsafeSlow(MAX_READ_BYTES),
            0,
            MAX_READ_BYTES,
            size - MAX_READ_BYTES,
        );
        const end = buffer.subarray(0, bytesRead);
        const missing = `[Fastploy] This log is longer than 32 MiB: its first lines are left out here.\n`;
        return missing + end.subarray(end.indexOf("\n") + 1).toString("utf-8");
    } finally {
        await file.close();
    }
}

class DeploymentLogService {
    /** An owner file that cannot be read is skipped. */
    private async forEachLogOwner(
        files: string[],
        task: (log: { owner: string; ownerPath: string; deploymentId: string }) => Promise<void>,
    ) {
        await mapConcurrent(
            files.filter((file) => file.endsWith(".owner")),
            FILE_CONCURRENCY,
            async (ownerFile) => {
                const ownerPath = path.join(PathUtils.deploymentLogsPath, ownerFile);
                const owner = await fsPromises.readFile(ownerPath, "utf-8").then(
                    (content) => content.trim(),
                    () => undefined,
                );
                if (owner !== undefined)
                    await task({ owner, ownerPath, deploymentId: ownerFile.slice(0, -".owner".length) });
            },
        );
    }

    async deleteLogsForMissingApps(existingAppIds: ReadonlySet<string>) {
        const files = await fsPromises.readdir(PathUtils.deploymentLogsPath).catch((): string[] => []);
        await this.forEachLogOwner(files, async ({ owner, ownerPath, deploymentId }) => {
            const logPath = PathUtils.appDeploymentLogFile(deploymentId);
            if (existingAppIds.has(owner) && (await fileExists(logPath))) return;
            await Promise.all([fsPromises.rm(logPath, { force: true }), fsPromises.rm(ownerPath, { force: true })]);
        });

        const names = new Set(files);
        const unownedLogs = files.filter(
            (file) => file.endsWith(".log") && !names.has(`${file.slice(0, -".log".length)}.owner`),
        );
        await mapConcurrent(unownedLogs, FILE_CONCURRENCY, async (logFile) => {
            const logPath = path.join(PathUtils.deploymentLogsPath, logFile);
            try {
                const stat = await fsPromises.stat(logPath);
                if (stat.mtimeMs > Date.now() - UNOWNED_LOG_RETENTION_MS) return;
                await fsPromises.rm(logPath, { force: true });
            } catch {}
        });
    }

    /** Reads file names only, and asks only about the Deployments that have a log. */
    async deleteLogsPastRetention() {
        const files = await fsPromises.readdir(PathUtils.deploymentLogsPath).catch((): string[] => []);
        const ids = files.filter((file) => file.endsWith(".log")).map((file) => file.slice(0, -".log".length));
        if (ids.length === 0) return;
        const now = new Date();
        const expired = (await this.retentionFacts(ids)).filter((facts) => !isLogKept(facts, now));
        await mapConcurrent(expired, FILE_CONCURRENCY, ({ id }) =>
            Promise.all([
                fsPromises.rm(PathUtils.appDeploymentLogFile(id), { force: true }),
                fsPromises.rm(PathUtils.appDeploymentLogOwnerFile(id), { force: true }),
            ]),
        );
    }

    /** The App of a Deployment whose log retention deleted, so whoever may read it is told why it is gone. */
    async appOfPrunedLog(deploymentId: string): Promise<string | undefined> {
        const [facts] = await this.retentionFacts([deploymentId]);
        return facts && !isLogKept(facts, new Date()) ? facts.appId : undefined;
    }

    /** An ID without a Deployment is left out. Each count stops at the limit, on the `(appId, sequence)` index. */
    private retentionFacts(ids: string[]) {
        return dataAccess.client.$queryRaw<(LogRetentionFacts & { id: string; appId: string })[]>`
            SELECT d.id, d."appId", d.status, d."createdAt", d."encryptedApp" IS NOT NULL AS rollbackable,
                (SELECT count(*)::int FROM (
                    SELECT 1 FROM "AppDeployment" later
                    WHERE later."appId" = d."appId" AND later.sequence > d.sequence
                    LIMIT ${KEPT_LOG_DEPLOYMENTS}
                ) newer) AS newer
            FROM "AppDeployment" d
            WHERE d.id = ANY(${ids})`;
    }

    async deleteAllForApp(appId: string) {
        const files = await fsPromises.readdir(PathUtils.deploymentLogsPath).catch((): string[] => []);
        await this.forEachLogOwner(files, async ({ owner, ownerPath, deploymentId }) => {
            if (owner !== appId) return;
            await Promise.all([
                fsPromises.rm(PathUtils.appDeploymentLogFile(deploymentId), { force: true }),
                fsPromises.rm(ownerPath, { force: true }),
            ]);
        });
    }
    async setOwnerAppId(deploymentId: string, appId: string) {
        await fsPromises.mkdir(PathUtils.deploymentLogsPath, { recursive: true });
        try {
            await fsPromises.writeFile(PathUtils.appDeploymentLogOwnerFile(deploymentId), appId, {
                encoding: "utf-8",
                flag: "wx",
            });
        } catch (error) {
            if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
            if ((await this.getOwnerAppId(deploymentId)) !== appId) {
                throw new Error("Deployment belongs to another App.");
            }
        }
    }

    /** In bytes; 0 before its first line. */
    async sizeOf(deploymentId: string): Promise<number> {
        return fsPromises.stat(PathUtils.appDeploymentLogFile(deploymentId)).then(
            ({ size }) => size,
            () => 0,
        );
    }

    async getOwnerAppId(deploymentId: string): Promise<string | null> {
        try {
            return (
                (await fsPromises.readFile(PathUtils.appDeploymentLogOwnerFile(deploymentId), "utf-8")).trim() || null
            );
        } catch {
            return null;
        }
    }

    /** The last pending append per deployment, so concurrent writers land in the order they wrote. */
    private readonly writeQueues = new Map<string, Promise<void>>();

    writeLogs(deploymentId: string, logMessage: string, addDate = true, addNewLine = true): Promise<void> {
        const text = `${addDate ? `[${new Date().toISOString()}]: ` : ""}${logMessage}${addNewLine ? "\n" : ""}`;
        const write = (this.writeQueues.get(deploymentId) ?? Promise.resolve()).then(() =>
            this.appendLog(deploymentId, text),
        );
        this.writeQueues.set(deploymentId, write);
        void write.then(() => {
            if (this.writeQueues.get(deploymentId) === write) this.writeQueues.delete(deploymentId);
        });
        return write;
    }

    private async appendLog(deploymentId: string, text: string) {
        try {
            await fsPromises.mkdir(PathUtils.deploymentLogsPath, { recursive: true });
            await fsPromises.appendFile(PathUtils.appDeploymentLogFile(deploymentId), text, { encoding: "utf-8" });
        } catch (ex) {
            console.error(`Error writing logs for deployment ${deploymentId}:`, ex);
        }
    }

    async catchErrosAndLog<TReturnType>(deploymentId: string, fn: () => Promise<TReturnType>): Promise<TReturnType> {
        try {
            await fsPromises.mkdir(PathUtils.deploymentLogsPath, { recursive: true });
            return await fn();
        } catch (ex) {
            const message = ex instanceof Error ? ex.message : String(ex);
            console.error(`Error in deployment ${deploymentId}: ${message}`, ex);
            await this.writeLogs(deploymentId, `[Error]: ${message}`);
            throw ex;
        }
    }

    /** Reads on once `streamedData` is done, so a slow reader holds one chunk. */
    async getLogsStream(
        deploymentId: string,
        streamedData: (data: string, offset: number) => void | Promise<void>,
        offset = 0,
    ) {
        const logFilePath = await this.getExistingLogFilePath(deploymentId);
        if (!logFilePath) {
            throw new Error(`The log file for deployment ${deploymentId} does not exist.`);
        }

        let bytesRead = offset;
        if (offset > (await fsPromises.stat(logFilePath)).size) throw new Error("Deployment log was truncated.");
        let closed = false;
        let activeRead: fs.ReadStream | undefined;

        const readFileFromLastCheckpoint = async () => {
            activeRead = fs.createReadStream(logFilePath, { encoding: "utf8", start: bytesRead, flags: "r" });
            try {
                for await (const chunk of activeRead as AsyncIterable<string>) {
                    if (closed) return;
                    bytesRead += Buffer.byteLength(chunk, "utf8");
                    await streamedData(chunk, bytesRead);
                }
            } catch (err) {
                if (!closed) console.error(`Error reading log file ${logFilePath}:`, err);
            }
        };

        // Reads run one after another, each starting where the previous one ended; otherwise several change events
        // start at the same offset and stream the same bytes twice. One waiting read covers every change before it.
        let readChain = Promise.resolve();
        let waiting = false;
        const readNext = () => {
            if (waiting || closed) return;
            waiting = true;
            readChain = readChain.then(() => {
                waiting = false;
                return closed ? undefined : readFileFromLastCheckpoint();
            });
        };

        const watcher = fs.watch(logFilePath, (eventType) => {
            if (eventType === "change") readNext();
        });
        watcher.on("error", (err) => console.error(`Error watching log file ${logFilePath}:`, err));
        readNext();

        return () => {
            closed = true;
            watcher.close();
            activeRead?.destroy();
        };
    }

    async getLogsById(deploymentId: string, tailLines?: number): Promise<string> {
        const logFilePath = await this.getExistingLogFilePath(deploymentId);

        if (!logFilePath) {
            if (await this.appOfPrunedLog(deploymentId)) return LOG_NOT_KEPT;
            return `The log file for deployment ${deploymentId} does not exist.`;
        }

        return this.getTailLogContent(await endOfLog(logFilePath), tailLines);
    }

    private async getExistingLogFilePath(deploymentId: string): Promise<string | undefined> {
        await fsPromises.mkdir(PathUtils.deploymentLogsPath, { recursive: true });
        const logFilePath = PathUtils.appDeploymentLogFile(deploymentId);

        if (!(await fileExists(logFilePath))) {
            return undefined;
        }

        return logFilePath;
    }

    private getTailLogContent(logContent: string, tailLines?: number) {
        if (tailLines === undefined) {
            return logContent;
        }

        if (tailLines <= 0) {
            return "";
        }

        const hasTrailingNewLine = logContent.endsWith("\n");
        const lines = logContent.split("\n");
        if (hasTrailingNewLine) {
            lines.pop();
        }

        const tailedLogContent = lines.slice(-tailLines).join("\n");
        if (!hasTrailingNewLine || tailedLogContent.length === 0) {
            return tailedLogContent;
        }

        return `${tailedLogContent}\n`;
    }
}

const deploymentLogService = new DeploymentLogService();
export default deploymentLogService;

export const dlog = async (deploymentId: string, data: string, addDate = true, addNewLine = true) => {
    await deploymentLogService.writeLogs(deploymentId, data, addDate, addNewLine);
};
