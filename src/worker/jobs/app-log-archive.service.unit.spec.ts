import fs from "node:fs/promises";
import path from "node:path";
import { mockPathUtilsForTests } from "@/__tests__/path-test.utils";
import appLogsService from "@/server/apps/app-logs.service";
import runtimeClient from "@/server/runtime/runtime-client";
import { PathUtils } from "@/server/utils/path.utils";
import appLogArchiveService from "./app-log-archive.service";
import scheduleService from "./schedule.service";

const { originalInternalDataRoot, originalTempDataRoot } = mockPathUtilsForTests();

describe("app-log-archive.service", () => {
    beforeEach(async () => {
        await fs.rm(PathUtils.persistedLogsPath, { recursive: true, force: true });
    });

    afterAll(async () => {
        await fs.rm(PathUtils.persistedLogsPath, { recursive: true, force: true });

        if (originalInternalDataRoot) {
            Object.defineProperty(PathUtils, "internalDataRoot", originalInternalDataRoot);
        }
        if (originalTempDataRoot) {
            Object.defineProperty(PathUtils, "tempDataRoot", originalTempDataRoot);
        }

        vi.restoreAllMocks();
    });

    describe("daily log archive", () => {
        const replica = (id: string) => ({
            id,
            replicaId: id,
            appId: "app-1",
            deploymentId: null,
            environmentId: "environment-1",
            serverId: "server-1",
            serverName: "server-1",
            desiredState: "RUN",
            phase: "RUNNING",
            ready: true,
            restarts: 0,
            serverReach: "CONNECTED" as const,
        });
        const day = () => new Date("2026-09-15T15:30:00");

        /** The App's Replicas; the Agent answers the logs of those in `readable` and fails the others. */
        function mockReplicas(replicas: ReturnType<typeof replica>[], readable: string[]) {
            vi.spyOn(runtimeClient, "liveReplicas").mockResolvedValue(replicas);
            vi.spyOn(runtimeClient, "logs").mockImplementation(async function* (target) {
                const id =
                    "replicaId" in target ? target.replicaId : "taskId" in target ? target.taskId : target.buildId;
                if (!readable.includes(id)) throw new Error("The Server cannot be reached");
                yield {
                    time: "2026-09-15T08:00:00Z",
                    stream: "stdout" as const,
                    log: `hello from ${id}`,
                };
            });
        }

        afterEach(() => vi.restoreAllMocks());

        it("does nothing for an App without Replicas", async () => {
            mockReplicas([], []);

            await expect(appLogArchiveService.writeAppLogsToDiskForApp("app-1", day())).resolves.toBeUndefined();
            await expect(fs.access(PathUtils.appLogsFolder("app-1"))).rejects.toThrow();
        });

        it("archives each Replica's day of logs and removes the plain log files", async () => {
            mockReplicas([replica("api-1"), replica("api-2")], ["api-1"]);
            const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

            const result = await appLogArchiveService.writeAppLogsToDiskForApp("app-1", day());

            expect(result?.appId).toBe("app-1");
            expect(result?.date.getHours()).toBe(0);
            expect(consoleError).toHaveBeenCalledWith(
                expect.stringContaining("Replica api-2 of App app-1"),
                expect.any(Error),
            );
            const files = await fs.readdir(PathUtils.appLogsFolder("app-1"));
            expect(files).toEqual([path.basename(PathUtils.appLogsFile("app-1", result?.date ?? day()))]);
            expect(runtimeClient.logs).toHaveBeenCalledWith(expect.objectContaining({ replicaId: "api-1" }), {
                since: result?.date.toISOString(),
            });
        });

        it("writes no archive when no Replica's logs could be read", async () => {
            mockReplicas([replica("api-1")], []);
            vi.spyOn(console, "error").mockImplementation(() => undefined);

            await expect(appLogArchiveService.writeAppLogsToDiskForApp("app-1")).resolves.toBeUndefined();
            await expect(fs.readdir(PathUtils.appLogsFolder("app-1"))).resolves.toEqual([]);
        });

        it("archives yesterday's logs, then deletes old ones, every day; a failure reaches the scheduler", async () => {
            const scheduleJob = vi.spyOn(scheduleService, "scheduleJob").mockImplementation(() => undefined);
            const archive = vi
                .spyOn(appLogArchiveService, "backupLogsForAllRunningAppsForYesterday")
                .mockResolvedValue();
            const prune = vi.spyOn(appLogsService, "deleteOldAppLogs").mockResolvedValue();

            appLogArchiveService.configureCronJobs();
            const [job] = scheduleJob.mock.calls;
            assert.isDefined(job);
            const [name, cron, callback] = job;

            expect([name, cron]).toEqual(["daily-logs-to-file", "10 0 * * *"]);
            await (callback as () => Promise<void>)();
            expect(archive).toHaveBeenCalledBefore(prune);
            archive.mockRejectedValueOnce(new Error("db down"));
            await expect((callback as () => Promise<void>)()).rejects.toThrow("db down");
        });
    });
});
