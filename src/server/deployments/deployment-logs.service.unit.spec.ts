import fs from "node:fs/promises";
import { mockPathUtilsForTests } from "@/__tests__/path-test.utils";
import { PathUtils } from "../utils/path.utils";
import deploymentLogService from "./deployment-logs.service";

const { originalInternalDataRoot, originalTempDataRoot } = mockPathUtilsForTests();

describe("deployment-logs.service", () => {
    beforeEach(async () => {
        await fs.rm(PathUtils.deploymentLogsPath, { recursive: true, force: true });
    });

    afterAll(async () => {
        await fs.rm(PathUtils.deploymentLogsPath, { recursive: true, force: true });

        if (originalInternalDataRoot) {
            Object.defineProperty(PathUtils, "internalDataRoot", originalInternalDataRoot);
        }

        if (originalTempDataRoot) {
            Object.defineProperty(PathUtils, "tempDataRoot", originalTempDataRoot);
        }

        vi.restoreAllMocks();
    });

    it("reuses the same owner binding across retries and refuses rebinding", async () => {
        await deploymentLogService.setOwnerAppId("retry", "app-1");
        await expect(deploymentLogService.setOwnerAppId("retry", "app-1")).resolves.toBeUndefined();
        await expect(deploymentLogService.setOwnerAppId("retry", "app-2")).rejects.toThrow(
            "Deployment belongs to another App.",
        );
        expect(await deploymentLogService.getOwnerAppId("retry")).toBe("app-1");
    });

    it("appends concurrent writes in the order they were made", async () => {
        await Promise.all(
            ["one", "two", "three"].map((line) => deploymentLogService.writeLogs("ordered", line, false)),
        );

        await expect(deploymentLogService.getLogsById("ordered")).resolves.toBe("one\ntwo\nthree\n");
    });

    it("returns full deployment logs by id", async () => {
        const deploymentId = "deploy-full";
        await writeLogFile(deploymentId, "line-1\nline-2\nline-3\n");

        await expect(deploymentLogService.getLogsById(deploymentId)).resolves.toBe("line-1\nline-2\nline-3\n");
    });

    it("returns only the last tail lines when requested", async () => {
        const deploymentId = "deploy-tail";
        await writeLogFile(deploymentId, "line-1\nline-2\nline-3\nline-4\n");

        await expect(deploymentLogService.getLogsById(deploymentId, 2)).resolves.toBe("line-3\nline-4\n");
    });

    it("returns a missing file message when deployment log does not exist", async () => {
        await expect(deploymentLogService.getLogsById("missing-deploy")).resolves.toBe(
            "The log file for deployment missing-deploy does not exist.",
        );
    });

    it("streams the existing log content before watching for updates", async () => {
        const deploymentId = "deploy-stream";
        await writeLogFile(deploymentId, "first\nsecond\n");

        const streamedChunks: string[] = [];
        const closeListener = await deploymentLogService.getLogsStream(deploymentId, (chunk) => {
            streamedChunks.push(chunk);
        });

        await vi.waitFor(() => {
            expect(streamedChunks.join("")).toBe("first\nsecond\n");
        });

        closeListener?.();
    });

    it("streams each appended byte exactly once when writes arrive in bursts", async () => {
        const deploymentId = "deploy-burst";
        await writeLogFile(deploymentId, "start\n");
        const streamedChunks: string[] = [];
        const closeListener = await deploymentLogService.getLogsStream(deploymentId, (chunk) => {
            streamedChunks.push(chunk);
        });
        const logPath = PathUtils.appDeploymentLogFile(deploymentId);
        let expected = "start\n";
        for (let index = 0; index < 40; index++) {
            const line = `line-${index}\n`;
            expected += line;
            await fs.appendFile(logPath, line);
        }

        await vi.waitFor(() => expect(streamedChunks.join("").length).toBeGreaterThanOrEqual(expected.length), {
            timeout: 5_000,
        });
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(streamedChunks.join("")).toBe(expected);
        closeListener?.();
    });

    it("resumes at a UTF-8 byte offset and includes output written during a disconnect", async () => {
        await writeLogFile("resume", "first ☃\nmissed 🌍\n");
        const received: string[] = [];
        const offsets: number[] = [];
        const stop = await deploymentLogService.getLogsStream(
            "resume",
            (text, offset) => {
                received.push(text);
                offsets.push(offset);
            },
            Buffer.byteLength("first ☃\n"),
        );
        await vi.waitFor(() => expect(received.join("")).toBe("missed 🌍\n"));
        expect(offsets.at(-1)).toBe(Buffer.byteLength("first ☃\nmissed 🌍\n"));
        stop();
        await expect(deploymentLogService.getLogsStream("resume", () => {}, 1000)).rejects.toThrow("truncated");
        await expect(deploymentLogService.getLogsStream("missing", () => {})).rejects.toThrow("does not exist");
    });

    it("deletes every deployment log owned by an App", async () => {
        await writeLogFile("owned-1", "one\n");
        await writeLogFile("owned-2", "two\n");
        await writeLogFile("other", "three\n");
        await fs.writeFile(PathUtils.appDeploymentLogOwnerFile("owned-1"), "app-1", "utf-8");
        await fs.writeFile(PathUtils.appDeploymentLogOwnerFile("owned-2"), "app-1", "utf-8");
        await fs.writeFile(PathUtils.appDeploymentLogOwnerFile("other"), "app-2", "utf-8");

        await deploymentLogService.deleteAllForApp("app-1");

        await expect(fs.access(PathUtils.appDeploymentLogFile("owned-1"))).rejects.toThrow();
        await expect(fs.access(PathUtils.appDeploymentLogOwnerFile("owned-2"))).rejects.toThrow();
        await expect(fs.readFile(PathUtils.appDeploymentLogFile("other"), "utf-8")).resolves.toBe("three\n");
    });

    it("deletes logs for missing Apps and dangling owner metadata", async () => {
        await writeLogFile("existing", "one\n");
        await writeLogFile("missing", "two\n");
        await fs.writeFile(PathUtils.appDeploymentLogOwnerFile("existing"), "app-1", "utf-8");
        await fs.writeFile(PathUtils.appDeploymentLogOwnerFile("missing"), "app-gone", "utf-8");
        await fs.writeFile(PathUtils.appDeploymentLogOwnerFile("dangling"), "app-1", "utf-8");

        await deploymentLogService.deleteLogsForMissingApps(new Set(["app-1"]));

        await expect(fs.readFile(PathUtils.appDeploymentLogFile("existing"), "utf-8")).resolves.toBe("one\n");
        await expect(fs.access(PathUtils.appDeploymentLogFile("missing"))).rejects.toThrow();
        await expect(fs.access(PathUtils.appDeploymentLogOwnerFile("missing"))).rejects.toThrow();
        await expect(fs.access(PathUtils.appDeploymentLogOwnerFile("dangling"))).rejects.toThrow();
    });

    it("expires legacy unowned deployment logs without touching recent active logs", async () => {
        await writeLogFile("legacy", "old\n");
        await writeLogFile("recent", "new\n");
        const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
        await fs.utimes(PathUtils.appDeploymentLogFile("legacy"), twoDaysAgo, twoDaysAgo);

        await deploymentLogService.deleteLogsForMissingApps(new Set());

        await expect(fs.access(PathUtils.appDeploymentLogFile("legacy"))).rejects.toThrow();
        await expect(fs.readFile(PathUtils.appDeploymentLogFile("recent"), "utf-8")).resolves.toBe("new\n");
    });
});

async function writeLogFile(deploymentId: string, content: string) {
    await fs.mkdir(PathUtils.deploymentLogsPath, { recursive: true });
    await fs.writeFile(PathUtils.appDeploymentLogFile(deploymentId), content, "utf-8");
}
