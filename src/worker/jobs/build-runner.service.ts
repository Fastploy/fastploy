import appService from "@/server/apps/app.service";
import { LogEnd } from "@/server/builds/build-log-end.utils";
import { maskableValues, maskValues } from "@/server/builds/build-mask.utils";
import buildQueueService from "@/server/builds/build-queue.service";
import deploymentLogService, { dlog } from "@/server/deployments/deployment-logs.service";
import runtimeClient from "@/server/runtime/runtime-client";
import { liveChanges } from "@/server/utils/live-changes.utils";
import { runSteps } from "@/server/utils/pass.utils";
import { formatBytes } from "@/shared/format/number";
import scheduleService from "./schedule.service";

const SERVER_DISK_FULL =
    "The Server that ran the build ran out of disk space. Free space on it, or choose a Build Server with more disk: the Compute's Settings tab, Build capacity.";
/** How long an ended build waits for its log to be copied before its Deployment hears of it anyway. */
const LOG_GRACE_MS = 30_000;
/** In entries. */
const SAVE_EVERY = 50;
const MIB = 1024 * 1024;
/**
 * What the control plane's disk, which every Organization shares, keeps of one build's output: its start, and its end,
 * which holds the error. A build may print without end, and goes on either way.
 */
const KEPT_START_MIB = 8;
const KEPT_END_MIB = 2;

/** A pinned commit's deployment, as from fastploy.yaml, skips the Dockerfile check a dashboard deploy runs. */
export function buildLogReason(log: string) {
    if (log.includes("failed to read dockerfile")) {
        const path = /Dockerfile path: (\S+)/.exec(log)?.[1] ?? "the App's Dockerfile path";
        return `There is no Dockerfile at ${path} in the commit that was built. The path starts at the repository's root.`;
    }
    if (log.includes("Railpack could not determine how to build the app")) return railpackFoundNoApp(log);
    // The registry keeps images in object storage, so a full disk is the build Server's.
    if (log.includes("no space left on device")) return SERVER_DISK_FULL;
    const foreign = /'([^']+)' is not an allowed gateway source/.exec(log)?.[1];
    if (foreign)
        return `The Dockerfile's "# syntax=" line names ${foreign}. Builds run only Docker's own Dockerfile syntax (docker/dockerfile): name a version of it, or remove the line.`;
    const refused = /^error: (.+ leads out of the repository\..+)$/m.exec(log)?.[1];
    if (refused) return refused;
    const solveErrors = [...log.matchAll(/error: failed to solve: (.+)/gi)];
    const detail = solveErrors.at(-1)?.[1]?.trim();
    return detail ? `The build failed: ${detail.length > 400 ? `${detail.slice(0, 400)}…` : detail}` : undefined;
}

/** Railpack lists what it read; its folders are where the app may be. */
function railpackFoundNoApp(log: string) {
    const listed = log.split("The app contents that Railpack analyzed contains:")[1] ?? "";
    const folders = [...listed.matchAll(/^\s*[├└]── ([^./][^/\s]*)\/\s*$/gm)].map(([, name]) => `${name}/`);
    const holds = folders.length ? `, which holds ${folders.join(", ")}` : "";
    return `Railpack found no app to build in the App's root directory${holds}. Set Root directory to the folder with the app, or add a Dockerfile.`;
}

const OUTPUT_HELD = `[Fastploy] The build printed more than ${KEPT_START_MIB} MiB. The rest is held back until it ends: its last ${KEPT_END_MIB} MiB follow here then.`;

/** One build's output on its way to the Deployment log: its start as it comes, then its end once the build ended. */
class StoredOutput {
    private readonly end = new LogEnd(KEPT_END_MIB * MIB);

    private constructor(
        private readonly deploymentId: string,
        private room: number,
    ) {}

    static async of(deploymentId: string) {
        return new StoredOutput(deploymentId, KEPT_START_MIB * MIB - (await deploymentLogService.sizeOf(deploymentId)));
    }

    get holding() {
        return this.room <= 0;
    }

    async write(line: string) {
        await dlog(this.deploymentId, line, false);
        this.room -= Buffer.byteLength(line) + 1;
        if (this.holding) await dlog(this.deploymentId, OUTPUT_HELD);
    }

    hold(line: string) {
        this.end.add(line);
    }

    async finish() {
        const { text, leftOut } = this.end.take();
        if (leftOut > 0)
            await dlog(
                this.deploymentId,
                `[Fastploy] ${formatBytes(leftOut)} of the build's output are left out here.`,
            );
        if (text) await dlog(this.deploymentId, text, false, false);
    }
}

type LoggedBuild = Awaited<ReturnType<typeof buildQueueService.logged>>[number];

/**
 * Request code signals a build's start and end (`fastploy_build`); the sweep every few seconds catches what a signal
 * missed.
 */
class BuildRunnerService {
    private readonly following = new Set<string>();
    private readonly handling = new Set<string>();

    configure() {
        scheduleService.scheduleJob("builds", "*/5 * * * * *", () => this.tick());
    }

    async changed(deploymentId: string) {
        const build = await buildQueueService.named(deploymentId);
        if (build?.buildJobName) liveChanges.publish({ topic: "build", id: build.buildJobName, appId: build.appId });
        await this.tick();
    }

    async tick() {
        await runSteps({
            "[Builds] The queue was not swept.": () => buildQueueService.sweep(),
            "[Builds] The running builds' logs were not followed.": () => this.follow(),
            "[Builds] The ended builds were not handled.": () => this.handleEnded(),
        });
    }

    /** Each once in this worker. */
    async follow() {
        for (const build of await buildQueueService.logged()) {
            if (this.following.has(build.id)) continue;
            this.following.add(build.id);
            void this.copyLog(build)
                .catch((error: unknown) =>
                    console.warn(`[Builds] The log of build ${build.buildJobName} stopped.`, error),
                )
                .finally(() => this.following.delete(build.id));
        }
    }

    async handleEnded(now = Date.now()) {
        for (const build of await buildQueueService.unhandled()) {
            const finished = build.buildFinishedAt?.getTime() ?? 0;
            if (!build.buildLogDoneAt && this.following.has(build.id) && now - finished < LOG_GRACE_MS) continue;
            if (this.handling.has(build.id)) continue;
            this.handling.add(build.id);
            try {
                await this.handle(build);
            } catch (error) {
                console.error(`[Builds] Build ${build.buildJobName} will be handed to its Deployment again.`, error);
            } finally {
                this.handling.delete(build.id);
            }
        }
    }

    private async handle(build: Awaited<ReturnType<typeof buildQueueService.unhandled>>[number]) {
        const name = build.buildJobName ?? "";
        if (build.buildState === "SUCCEEDED") {
            await appService.completeBuild(build.appId, build.id, name, build.gitCommitHash ?? undefined);
        } else {
            const log = await deploymentLogService.getLogsById(build.id, 50);
            const reason = buildLogReason(log) ?? build.buildError ?? "The build failed.";
            await dlog(build.id, `[ERROR] Build ${name} failed: ${reason}`);
            await appService.failBuild(build.appId, build.id, name, reason);
        }
        await buildQueueService.markHandled(build.id);
    }

    /**
     * Resumes where the last copy stopped, with values hidden, to the log's end once the build ended. Past the start it
     * keeps, it holds only the output's end until the build ends; a copy that stops meanwhile reads that part again.
     */
    private async copyLog(build: LoggedBuild) {
        if (!build.buildServerId || !build.buildJobName) return;
        const masked = maskableValues(build.values);
        if (!build.buildLogAt) await dlog(build.id, `Building on Server ${build.buildServer?.name ?? ""}.`);
        const output = await StoredOutput.of(build.id);
        let last = build.buildLogAt;
        let count = 0;
        const entries = runtimeClient.logs(
            { buildId: build.buildJobName, environmentId: build.app.environmentId, serverId: build.buildServerId },
            { follow: true, ...(last ? { since: last } : {}) },
        );
        for await (const entry of entries) {
            // A resumed copy starts at the last line it copied.
            if (entry.time === build.buildLogAt) continue;
            const line = maskValues(entry.log, masked);
            if (output.holding) {
                output.hold(line);
                continue;
            }
            await output.write(line);
            last = entry.time;
            if (++count % SAVE_EVERY === 0 || output.holding)
                await buildQueueService.recordLogged(build.id, last, false);
        }
        await output.finish();
        await buildQueueService.recordLogged(build.id, last, true);
    }
}

const buildRunnerService = new BuildRunnerService();
export default buildRunnerService;
