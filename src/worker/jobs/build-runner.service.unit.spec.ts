vi.mock("@/server/apps/app.service", () => ({ default: { completeBuild: vi.fn(), failBuild: vi.fn() } }));
vi.mock("@/server/builds/build-queue.service", () => ({
    default: {
        sweep: vi.fn(),
        logged: vi.fn().mockResolvedValue([]),
        recordLogged: vi.fn(),
        unhandled: vi.fn().mockResolvedValue([]),
        markHandled: vi.fn(),
        named: vi.fn(),
    },
}));
vi.mock("@/server/utils/live-changes.utils", () => ({ liveChanges: { publish: vi.fn() } }));
vi.mock("@/server/deployments/deployment-logs.service", () => ({
    default: { getLogsById: vi.fn().mockResolvedValue("") },
    dlog: vi.fn(),
}));
vi.mock("@/server/runtime/runtime-client", () => ({ default: { logs: vi.fn() } }));
vi.mock("./schedule.service", () => ({ default: { scheduleJob: vi.fn() } }));

import appService from "@/server/apps/app.service";
import buildQueueService from "@/server/builds/build-queue.service";
import deploymentLogService, { dlog } from "@/server/deployments/deployment-logs.service";
import runtimeClient from "@/server/runtime/runtime-client";
import { liveChanges } from "@/server/utils/live-changes.utils";
import buildRunnerService, { buildLogReason } from "./build-runner.service";

type Unhandled = Awaited<ReturnType<typeof buildQueueService.unhandled>>[number];
type Logged = Awaited<ReturnType<typeof buildQueueService.logged>>[number];

const ended = (overrides: Partial<Unhandled> = {}): Unhandled => ({
    id: "deployment-1",
    appId: "app-1",
    buildJobName: "b0123456789ab",
    buildState: "SUCCEEDED",
    buildError: null,
    buildFinishedAt: new Date(0),
    buildLogDoneAt: new Date(0),
    gitCommitHash: "abc123",
    ...overrides,
});

const running = (overrides: Partial<Logged> = {}): Logged => ({
    id: "deployment-1",
    buildJobName: "b0123456789ab",
    buildState: "RUNNING",
    buildServerId: "server-1",
    buildLogAt: null,
    buildFinishedAt: null,
    buildServer: { name: "build-1" },
    app: { environmentId: "env-1" },
    values: ["sk_live_secret_value", "short"],
    ...overrides,
});

async function* entries(...lines: [string, string][]) {
    for (const [time, log] of lines) yield { time, stream: "stdout", log } as never;
}

/** Lets the log copies the runner started in the background finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("buildLogReason", () => {
    it("names the Dockerfile path the commit does not have", () => {
        expect(buildLogReason("Dockerfile path: apps/api/Dockerfile\nERROR: failed to read dockerfile: open x")).toBe(
            "There is no Dockerfile at apps/api/Dockerfile in the commit that was built. The path starts at the repository's root.",
        );
    });

    it("blames a full disk on the Server that ran the build", () => {
        expect(buildLogReason("write /var/lib: no space left on device")).toMatch(/^The Server that ran the build/);
    });

    it("gives BuildKit's last error, shortened", () => {
        const log = `error: failed to solve: first\nerror: failed to solve: ${"x".repeat(500)}`;
        expect(buildLogReason(log)).toBe(`The build failed: ${"x".repeat(400)}…`);
        expect(buildLogReason("all fine")).toBeUndefined();
    });
});

describe("BuildRunnerService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(buildQueueService.logged).mockResolvedValue([]);
        vi.mocked(buildQueueService.unhandled).mockResolvedValue([]);
        vi.mocked(deploymentLogService.getLogsById).mockResolvedValue("");
    });

    it("copies a running build's log into its Deployment's log with the build variables' values hidden", async () => {
        vi.mocked(buildQueueService.logged).mockResolvedValue([running()]);
        vi.mocked(runtimeClient.logs).mockReturnValue(
            entries(["t1", "#5 0.42 using sk_live_secret_value"], ["t2", "#5 DONE short"]),
        );

        await buildRunnerService.follow();
        await settle();

        expect(runtimeClient.logs).toHaveBeenCalledWith(
            { buildId: "b0123456789ab", environmentId: "env-1", serverId: "server-1" },
            { follow: true },
        );
        expect(vi.mocked(dlog).mock.calls).toEqual([
            ["deployment-1", "Building on Server build-1."],
            ["deployment-1", "#5 0.42 using ***", false],
            ["deployment-1", "#5 DONE short", false],
        ]);
        expect(buildQueueService.recordLogged).toHaveBeenCalledWith("deployment-1", "t2", true);
    });

    it("resumes a copy after the last line it copied", async () => {
        vi.mocked(buildQueueService.logged).mockResolvedValue([running({ buildLogAt: "t1" })]);
        vi.mocked(runtimeClient.logs).mockReturnValue(entries(["t1", "copied already"], ["t2", "next"]));

        await buildRunnerService.follow();
        await settle();

        expect(runtimeClient.logs).toHaveBeenCalledWith(expect.anything(), { follow: true, since: "t1" });
        expect(vi.mocked(dlog).mock.calls).toEqual([["deployment-1", "next", false]]);
    });

    it("hands a build that succeeded to its Deployment, once", async () => {
        vi.mocked(buildQueueService.unhandled).mockResolvedValue([ended()]);

        await buildRunnerService.handleEnded();

        expect(appService.completeBuild).toHaveBeenCalledWith("app-1", "deployment-1", "b0123456789ab", "abc123");
        expect(buildQueueService.markHandled).toHaveBeenCalledWith("deployment-1");
    });

    it("fails the Deployment of a failed build with what its log says went wrong", async () => {
        vi.mocked(buildQueueService.unhandled).mockResolvedValue([
            ended({ buildState: "FAILED", buildError: "The build exited with code 1." }),
        ]);
        vi.mocked(deploymentLogService.getLogsById).mockResolvedValue("error: failed to solve: npm ci exited 1");

        await buildRunnerService.handleEnded();

        const reason = "The build failed: npm ci exited 1";
        expect(dlog).toHaveBeenCalledWith("deployment-1", `[ERROR] Build b0123456789ab failed: ${reason}`);
        expect(appService.failBuild).toHaveBeenCalledWith("app-1", "deployment-1", "b0123456789ab", reason);
    });

    it("falls back on the Agent's error when the log says nothing", async () => {
        vi.mocked(buildQueueService.unhandled).mockResolvedValue([
            ended({ buildState: "CANCELLED", buildError: "The build was cancelled." }),
        ]);

        await buildRunnerService.handleEnded();

        expect(appService.failBuild).toHaveBeenCalledWith(
            "app-1",
            "deployment-1",
            "b0123456789ab",
            "The build was cancelled.",
        );
    });

    it("waits for an ended build's log to be copied, up to a grace period", async () => {
        let finish: () => void = () => undefined;
        vi.mocked(buildQueueService.logged).mockResolvedValue([running()]);
        vi.mocked(runtimeClient.logs).mockReturnValue(
            (async function* () {
                await new Promise<void>((resolve) => {
                    finish = resolve;
                });
                yield* entries();
            })(),
        );
        await buildRunnerService.follow();
        const finished = new Date(1_000_000);
        vi.mocked(buildQueueService.unhandled).mockResolvedValue([
            ended({ buildFinishedAt: finished, buildLogDoneAt: null }),
        ]);

        await buildRunnerService.handleEnded(finished.getTime() + 1_000);
        expect(appService.completeBuild).not.toHaveBeenCalled();

        await buildRunnerService.handleEnded(finished.getTime() + 31_000);
        expect(appService.completeBuild).toHaveBeenCalledTimes(1);
        finish();
        await settle();
    });

    it("tells the App's pages a build started or ended, and acts on it at once", async () => {
        vi.mocked(buildQueueService.named).mockResolvedValue({ appId: "app-1", buildJobName: "b0123456789ab" });

        await buildRunnerService.changed("deployment-1");

        expect(liveChanges.publish).toHaveBeenCalledWith({ topic: "build", id: "b0123456789ab", appId: "app-1" });
        expect(buildQueueService.sweep).toHaveBeenCalled();
    });

    it("tries a build whose Deployment could not hear of it again on the next pass", async () => {
        vi.mocked(buildQueueService.unhandled).mockResolvedValue([ended()]);
        vi.mocked(appService.completeBuild).mockRejectedValueOnce(new Error("database is gone"));
        vi.spyOn(console, "error").mockImplementation(() => undefined);

        await buildRunnerService.handleEnded();
        expect(buildQueueService.markHandled).not.toHaveBeenCalled();

        await buildRunnerService.handleEnded();
        expect(buildQueueService.markHandled).toHaveBeenCalledWith("deployment-1");
    });
});
