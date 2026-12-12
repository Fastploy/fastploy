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
    default: { getLogsById: vi.fn().mockResolvedValue(""), sizeOf: vi.fn().mockResolvedValue(0) },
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

const ID = "deployment-1";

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

    it("says which link a build refused to follow, and which Dockerfile syntax it doesn't run", () => {
        const refusal =
            "ctx is a link that leads out of the repository. A build reads only the repository's own files: point the link at one of them, or replace it with the file.";
        expect(buildLogReason(`Dockerfile path: ./Dockerfile\nerror: ${refusal}\n`)).toBe(refusal);
        expect(
            buildLogReason("error: failed to solve: 'docker.io/acme/syntax:1' is not an allowed gateway source"),
        ).toMatch(/^The Dockerfile's "# syntax=" line names docker\.io\/acme\/syntax:1\./);
    });

    it("says Railpack found no app at the root directory, and the folders it holds", () => {
        const log = [
            "  ✖ Railpack could not determine how to build the app.",
            "  The app contents that Railpack analyzed contains:",
            "  ./",
            "  ├── .github/",
            "  ├── app/",
            "  ├── scripts/",
            "  ├── README.md",
            "  └── compose.yaml",
        ].join("\n");
        expect(buildLogReason(log)).toBe(
            "Railpack found no app to build in the App's root directory, which holds app/, scripts/. Set Root directory to the folder with the app, or add a Dockerfile.",
        );
        expect(buildLogReason("✖ Railpack could not determine how to build the app.")).toBe(
            "Railpack found no app to build in the App's root directory. Set Root directory to the folder with the app, or add a Dockerfile.",
        );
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
        vi.mocked(deploymentLogService.sizeOf).mockResolvedValue(0);
    });

    /** 16 KiB, as long as the Agent writes a line. */
    const line = (name: string) => `${name} `.padEnd(16 * 1024 - 1, "x");
    const MIB = 1024 * 1024;
    async function* printed(lines: number) {
        for (let index = 1; index <= lines; index++)
            yield { time: `t${index}`, stream: "stdout", log: line(`line ${index}`) } as never;
    }
    const stored = () => vi.mocked(dlog).mock.calls.map(([, text]) => text);

    it("keeps the start and the end of a build that prints without end, says what it left out, and reads on", async () => {
        vi.mocked(buildQueueService.logged).mockResolvedValue([running()]);
        // 100 MiB.
        vi.mocked(runtimeClient.logs).mockReturnValue(printed(6_400));

        await buildRunnerService.follow();
        await vi.waitFor(() => expect(buildQueueService.recordLogged).toHaveBeenLastCalledWith(ID, "t512", true));

        const log = stored();
        expect(Buffer.byteLength(log.join("\n"))).toBeLessThan(11 * MIB);
        expect(log[1]).toContain("line 1 ");
        expect(log.at(-3)).toContain("printed more than 8 MiB");
        expect(log.at(-2)).toMatch(/^\[Fastploy\] 90.* of the build's output are left out here\.$/);
        const end = log.at(-1)?.trimEnd().split("\n") ?? [];
        expect([end[0]?.trimEnd().slice(0, 10), end.at(-1)?.slice(0, 9)]).toEqual(["line 6273 ", "line 6400"]);
        expect(end).toHaveLength(128);
    });

    it("leaves out nothing of a build that prints a little more than its log keeps at once", async () => {
        vi.mocked(buildQueueService.logged).mockResolvedValue([running()]);
        vi.mocked(runtimeClient.logs).mockReturnValue(printed(514));

        await buildRunnerService.follow();
        await vi.waitFor(() => expect(buildQueueService.recordLogged).toHaveBeenLastCalledWith(ID, "t512", true));

        expect(stored().at(-1)).toBe(`${line("line 513")}\n${line("line 514")}\n`);
        expect(stored().join()).not.toContain("left out here");
    });

    it("counts what an earlier copy of the log stored", async () => {
        vi.mocked(buildQueueService.logged).mockResolvedValue([running({ buildLogAt: "t1" })]);
        vi.mocked(deploymentLogService.sizeOf).mockResolvedValue(8 * MIB);
        vi.mocked(runtimeClient.logs).mockReturnValue(
            entries(["t2", "using sk_live_secret_value"], ["t3", "the error"]),
        );

        await buildRunnerService.follow();
        await settle();

        expect(stored()).toEqual(["using ***\nthe error\n"]);
        // A copy that stops meanwhile starts again where the stored start ends.
        expect(vi.mocked(buildQueueService.recordLogged).mock.calls).toEqual([[ID, "t1", true]]);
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
