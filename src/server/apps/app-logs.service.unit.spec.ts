import fs from "node:fs/promises";
import path from "node:path";
import { mockPathUtilsForTests } from "@/__tests__/path-test.utils";
import runtimeClient from "../runtime/runtime-client";
import { PathUtils } from "../utils/path.utils";
import appLogsService from "./app-logs.service";

const { originalInternalDataRoot, originalTempDataRoot } = mockPathUtilsForTests();

describe("app-logs.service", () => {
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

    it("deletes App log folders whose owner no longer exists", async () => {
        await fs.mkdir(PathUtils.appLogsFolder("app-1"), { recursive: true });
        await fs.mkdir(PathUtils.appLogsFolder("app-gone"), { recursive: true });
        await fs.writeFile(`${PathUtils.appLogsFolder("app-gone")}/old.log`, "stale", "utf-8");

        await appLogsService.deleteLogsForMissingApps(new Set(["app-1"]));

        await expect(fs.access(PathUtils.appLogsFolder("app-1"))).resolves.toBeUndefined();
        await expect(fs.access(PathUtils.appLogsFolder("app-gone"))).rejects.toThrow();
    });
    it("reads each live Replica's logs from its Server, one that cannot be reached as empty", async () => {
        const replica = (id: string) => ({
            id,
            replicaId: id,
            appId: "app-1",
            environmentId: "environment-1",
            serverId: "server-1",
            phase: "RUNNING",
            ready: true,
            restarts: 0,
        });
        vi.spyOn(runtimeClient, "liveReplicas").mockResolvedValue([replica("api-1"), replica("api-2")]);
        const logText = vi
            .spyOn(runtimeClient, "logText")
            .mockResolvedValueOnce("2026-12-06T08:00:00Z ready line\n")
            .mockRejectedValueOnce(new Error("The Server of this Replica cannot be reached right now."));
        vi.spyOn(console, "warn").mockImplementation(() => undefined);

        await expect(appLogsService.getCurrentLogs("app-1", 50)).resolves.toEqual([
            { replica: "api-1", logs: "2026-12-06T08:00:00Z ready line\n" },
            { replica: "api-2", logs: "" },
        ]);
        expect(logText).toHaveBeenCalledWith(expect.objectContaining({ replicaId: "api-1" }), {
            tail: 50,
            since: undefined,
        });

        logText.mockResolvedValue("");
        await appLogsService.getCurrentLogs("app-1", 50, "2026-12-06T07:00:00Z", { "api-1": "2026-12-06T08:00:00Z" });
        expect(logText).toHaveBeenCalledWith(expect.objectContaining({ replicaId: "api-1" }), {
            tail: undefined,
            since: "2026-12-06T08:00:00Z",
        });
        expect(logText).toHaveBeenCalledWith(expect.objectContaining({ replicaId: "api-2" }), {
            tail: undefined,
            since: "2026-12-06T07:00:00Z",
        });
        vi.restoreAllMocks();
    });

    it("deletes archives older than 20 days and stray files beside the App folders", async () => {
        const folder = PathUtils.appLogsFolder("app-1");
        await fs.mkdir(folder, { recursive: true });
        await fs.writeFile(path.join(folder, "old.tar.gz"), "old");
        await fs.writeFile(path.join(folder, "new.tar.gz"), "new");
        await fs.writeFile(PathUtils.appLogsFolder("stray.txt"), "stray");
        const old = new Date(Date.now() - 21 * 24 * 60 * 60 * 1000);
        await fs.utimes(path.join(folder, "old.tar.gz"), old, old);

        await appLogsService.deleteOldAppLogs();

        await expect(fs.readdir(folder)).resolves.toEqual(["new.tar.gz"]);
        await expect(fs.readdir(PathUtils.persistedLogsPath)).resolves.toEqual(["app-1"]);
    });
});
