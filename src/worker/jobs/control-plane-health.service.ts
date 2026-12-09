import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import dataAccess from "@/server/adapters/db.client";
import { probeGateway } from "@/server/compute/compute-gateway.utils";
import { gatewayDown } from "@/server/platform/worker-heartbeat.utils";
import { listenReconnects } from "@/server/signals/notify";
import { withDeadline } from "@/server/utils/deadline.utils";
import { markAlive } from "../liveness";
import scheduleService from "./schedule.service";

const JOB_NAME = "control-plane-heartbeat";
const HEARTBEAT_JOB_NAME = "worker-heartbeat";
/** Then the process exits, and Compose's `restart: unless-stopped` starts a fresh one. */
const EXIT_MS = 10 * 60_000;
const CHECK_TIMEOUT_MS = 10_000;
const KEEP_HEARTBEATS_MS = 24 * 60 * 60_000;

const worker = { id: randomUUID(), startedAt: new Date(), version: releaseVersion() };
let healthyAt = Date.now();

function releaseVersion(): string {
    try {
        const manifest = JSON.parse(readFileSync(path.join(process.cwd(), "package.json"), "utf8")) as {
            version?: string;
        };
        return manifest.version ?? "unknown";
    } catch {
        return "unknown";
    }
}

/**
 * The heartbeat row feeds `/api/health`. A minute tick pings the dead-man URL while the database, gateway and schedules
 * hold, so a worker that hangs or dies pages someone; ten minutes without a healthy tick end the process (crash-only
 * recovery). While PostgreSQL cannot archive WAL, each tick posts `/fail`, which pages at once: a lost host would lose
 * everything written since the last archived file.
 */
class ControlPlaneHealthService {
    configure(): void {
        healthyAt = Date.now();
        scheduleService.cancelJob(JOB_NAME);
        scheduleService.scheduleJob(JOB_NAME, "* * * * *", () => this.beat());
        scheduleService.cancelJob(HEARTBEAT_JOB_NAME);
        scheduleService.scheduleJob(HEARTBEAT_JOB_NAME, "*/15 * * * * *", () => this.writeHeartbeat());
    }

    /**
     * Records since when the API's Agent gateway has not answered, so it shows in `/api/health`; past two minutes the
     * worker container's own health check fails too.
     */
    async writeHeartbeat(now = new Date()): Promise<void> {
        const gatewayUnreachableSince = (await probeGateway()) ?? null;
        const beat = {
            beatAt: now,
            version: worker.version,
            schedules: { scheduled: scheduleService.getAllJobs(), overdue: scheduleService.overdueJobs(now.getTime()) },
            listenReconnects: listenReconnects(),
            gatewayUnreachableSince,
        };
        await dataAccess.client.workerHeartbeat.upsert({
            where: { id: worker.id },
            create: { id: worker.id, startedAt: worker.startedAt, ...beat },
            update: beat,
        });
        await dataAccess.client.workerHeartbeat.deleteMany({
            where: { beatAt: { lt: new Date(now.getTime() - KEEP_HEARTBEATS_MS) } },
        });
        if (!gatewayDown(gatewayUnreachableSince, now)) await markAlive();
    }

    async beat(now = Date.now()): Promise<void> {
        const problems = await this.currentProblems();
        if (problems.length === 0) {
            healthyAt = now;
            await this.ping(await this.archiveFailure());
            return;
        }
        const staleMs = now - healthyAt;
        console.error(`[Health] Control plane unhealthy for ${Math.round(staleMs / 1000)} s: ${problems.join(", ")}.`);
        if (staleMs > EXIT_MS && process.env.NODE_ENV === "production") {
            console.error("[Health] Exiting so the container restarts.");
            process.exit(1);
        }
    }

    private async currentProblems(): Promise<string[]> {
        const checks = await Promise.all([
            this.check("database", async () => {
                await dataAccess.client.$queryRaw`SELECT 1`;
                return true;
            }),
        ]);
        const problems = checks.filter((problem): problem is string => problem !== undefined);
        // Without the gateway no Compute answers; past ten minutes of it the worker exits and starts afresh.
        if (gatewayDown(await probeGateway())) {
            console.error("[Health] The API's Agent gateway has not answered for over two minutes.");
            problems.push("gateway");
        }
        const overdue = scheduleService.overdueJobs();
        if (overdue.length > 0) {
            console.error(`[Health] Jobs past their time limit: ${overdue.join(", ")}.`);
            problems.push("jobs");
        }
        return problems;
    }

    private async check(name: string, healthy: () => Promise<boolean>): Promise<string | undefined> {
        try {
            if (await withDeadline(healthy(), CHECK_TIMEOUT_MS, `The ${name} check did not answer.`)) return undefined;
        } catch (error) {
            console.error(`[Health] The ${name} check failed.`, error);
        }
        return name;
    }

    /** The continuous backup stopped at the last file it archived. */
    private async archiveFailure(): Promise<string | undefined> {
        try {
            const [archiver] = await dataAccess.client.$queryRaw<{ failing: boolean; wal: string | null }[]>`
                SELECT current_setting('archive_mode') <> 'off' AND last_failed_time IS NOT NULL
                    AND last_failed_time > coalesce(last_archived_time, '-infinity') AS "failing",
                    last_failed_wal AS "wal"
                FROM pg_stat_archiver`;
            if (!archiver?.failing) return undefined;
            const failure = `PostgreSQL cannot archive its WAL (${archiver.wal ?? "unknown file"}): the control-plane backup stopped at the last archived file.`;
            console.error(`[Health] ${failure}`);
            return failure;
        } catch (error) {
            console.error("[Health] The WAL archive's state could not be read.", error);
            return undefined;
        }
    }

    /** `/fail` pages at once. */
    private async ping(failure?: string): Promise<void> {
        const base = process.env.FP_DEAD_MAN_URL?.trim();
        if (!base) return;
        const url = failure ? `${base.replace(/\/+$/, "")}/fail` : base;
        try {
            const response = await fetch(url, {
                method: "POST",
                signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
                ...(failure ? { body: failure } : {}),
            });
            await response.body?.cancel();
            if (!response.ok) throw new Error(`The dead-man URL answered ${response.status}.`);
        } catch (error) {
            console.warn("[Health] Could not ping the dead-man URL.", error);
        }
    }
}

const controlPlaneHealthService = new ControlPlaneHealthService();
export default controlPlaneHealthService;
