import dataAccess from "@/server/adapters/db.client";
import type { UsageSample } from "@/server/metrics/usage-sample.utils";
import usageSamplerService from "@/server/metrics/usage-sampler.service";
import {
    type AutoscaleHistory,
    type AutoscaleRange,
    type AutoscaleReplica,
    type CpuRecommendation,
    nextReplicas,
    recommendFromCpu,
    type ScaleEvent,
    scaleEvents,
    startHistory,
} from "@/server/runtime/autoscale.utils";
import rolloutService from "@/server/runtime/rollout.service";
import workloadDesiredService from "@/server/runtime/workload-desired.service";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import scheduleService from "./schedule.service";

/** Apps decided at once: a scale-in waits up to 10 seconds for the entrances to leave its Replicas out. */
const APP_CONCURRENCY = 4;

/**
 * The newest rollout that served of each App the autoscaler may move: running, with no rollout under way, and with
 * the range its last served rollout opened with.
 */
const AUTOSCALED = {
    desiredState: "RUNNING",
    rollouts: {
        some: { acceptedAt: { not: null }, autoscaleMaxReplicas: { not: null } },
        none: { endedAt: null },
    },
};

type AutoscaledApp = Awaited<ReturnType<typeof autoscaledApps>>[number];

function autoscaledApps() {
    return dataAccess.client.app.findMany({
        where: AUTOSCALED,
        select: {
            id: true,
            liveReplicas: true,
            environment: { select: { computeId: true } },
            rollouts: {
                where: { acceptedAt: { not: null } },
                orderBy: { startedAt: "desc" },
                take: 1,
                select: {
                    id: true,
                    deploymentId: true,
                    replicas: true,
                    autoscaleMinReplicas: true,
                    autoscaleMaxReplicas: true,
                    autoscaleCpuPercent: true,
                },
            },
        },
    });
}

/**
 * Recommendations live in this process: a worker that starts, or an App that just rolled out, scales in only after a
 * whole 300-second window of readings.
 */
class AutoscalerService {
    private histories = new Map<string, AutoscaleHistory>();
    /** So a lasting condition is told once. */
    private readonly told = new Map<string, string>();
    private readonly unreadSince = new Map<string, number>();

    configure() {
        scheduleService.scheduleJob("autoscaler", "*/15 * * * * *", () => this.tick());
    }

    /** The Compute's CPU is read once. */
    async tick(now = Date.now()) {
        const apps = (await autoscaledApps()).filter((app) => app.rollouts[0]?.autoscaleMaxReplicas != null);
        const histories = new Map<string, AutoscaleHistory>();
        const computes = [...new Set(apps.map(({ environment }) => environment.computeId))];
        const usages = new Map(
            await Promise.all(computes.map(async (computeId) => [computeId, await this.read(computeId)] as const)),
        );
        await mapConcurrent(apps, APP_CONCURRENCY, async (app) => {
            const history = await this.decide(app, usages.get(app.environment.computeId), now).catch(
                (error: unknown) => {
                    console.error(`[Autoscaler] App ${app.id} was not scaled.`, error);
                    return this.histories.get(app.id);
                },
            );
            if (history) histories.set(app.id, history);
        });
        this.histories = histories;
        for (const states of [this.told, this.unreadSince])
            for (const appId of states.keys()) if (!histories.has(appId)) states.delete(appId);
    }

    private async read(computeId: string) {
        return usageSamplerService.sample(computeId, "autoscale").catch((error: unknown) => {
            console.warn(`[Autoscaler] The CPU of Compute ${computeId} was not read.`, error);
            return undefined;
        });
    }

    private async decide(app: AutoscaledApp, usage: UsageSample | undefined, now: number) {
        const [rollout] = app.rollouts;
        if (!rollout?.autoscaleMaxReplicas) return undefined;
        const range: AutoscaleRange = {
            min: rollout.autoscaleMinReplicas ?? 1,
            max: rollout.autoscaleMaxReplicas,
            cpuPercent: rollout.autoscaleCpuPercent ?? 70,
        };
        const current = app.liveReplicas ?? rollout.replicas;
        const spec = await workloadDesiredService.specOf(rollout.deploymentId);
        const replicas = await dataAccess.client.replica.findMany({
            where: { rolloutId: rollout.id, role: "APP", desiredState: "RUN" },
            select: { id: true, ready: true, readySince: true },
        });
        const cpu: CpuRecommendation = usage
            ? recommendFromCpu({
                  current,
                  reservationCores: (spec?.resources.cpuReservationMillis ?? 0) / 1000,
                  cpuPercent: range.cpuPercent,
                  replicas: readings(replicas, usage, current),
              })
            : { unread: true };
        const decision = nextReplicas(this.histories.get(app.id) ?? startHistory(now, current), {
            now,
            current,
            range,
            recommended: "unread" in cpu ? undefined : cpu.replicas,
        });
        const result =
            decision.replicas !== current || replicas.length < current
                ? await rolloutService.scale(app.id, decision.replicas)
                : undefined;
        // A rollout began meanwhile, or the App stopped: it keeps its count itself.
        if (result === undefined && decision.replicas !== current) return decision.history;
        if (!("unread" in cpu)) this.unreadSince.delete(app.id);
        else if (!this.unreadSince.has(app.id)) this.unreadSince.set(app.id, now);
        const unreadMs = now - (this.unreadSince.get(app.id) ?? now);
        await this.record(app.id, now, scaleEvents({ current, decision, range, cpu, unreadMs, result }));
        return decision.history;
    }

    private async record(appId: string, now: number, events: ScaleEvent[]) {
        const warning = events.find(({ warning }) => warning);
        if (!warning) this.told.delete(appId);
        const told = this.told.get(appId);
        const fresh = events.filter((event) => !event.warning || event.message !== told);
        if (warning) this.told.set(appId, warning.message);
        if (fresh.length === 0) return;
        await dataAccess.client.appEvent.createMany({
            data: fresh.map(({ reason, message }) => ({ appId, reason, message, at: new Date(now) })),
        });
    }
}

/**
 * Available once ready for the whole reading; Replicas the App should run but that found no room yet count as not
 * available.
 */
function readings(
    replicas: { id: string; ready: boolean; readySince: Date | null }[],
    usage: UsageSample,
    current: number,
): AutoscaleReplica[] {
    const readingStart = usage.at - usage.intervalSeconds * 1000;
    const placed = replicas.map(({ id, ready, readySince }) => ({
        available: ready && !!readySince && readySince.getTime() <= readingStart,
        cpuCores: usage.replicaCpuCores.get(id),
    }));
    const unplaced = Array.from({ length: Math.max(0, current - replicas.length) }, () => ({ available: false }));
    return [...placed, ...unplaced];
}

const autoscalerService = new AutoscalerService();
export default autoscalerService;
