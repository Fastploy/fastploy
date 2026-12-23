import type { Prisma } from "@prisma/client";
import dataAccess from "../adapters/db.client";
import controlPlaneRestoreService from "./control-plane-restore.service";
import { type AssignedJob, jobAssignment } from "./job-assignment.utils";
import { newestRolloutIds } from "./newest-rollout.utils";
import placementService from "./placement.service";
import serverLeaseService from "./server-lease.service";
import type { LossVerdict } from "./server-loss.utils";
import workloadDesiredService from "./workload-desired.service";
import { assignOwnership } from "./workload-ownership.utils";
import { cronWorkload } from "./workload-plan.utils";

type Transaction = Prisma.TransactionClient;
type LossContext = Parameters<typeof serverLeaseService.verdict>[1];

const CRON = "cron:";

const JOB_APPS = { deletionStatus: null, previewSourceAppId: null } satisfies Prisma.AppWhereInput;
const computeJobs = (computeId: string) =>
    ({ app: { environment: { computeId }, ...JOB_APPS } }) satisfies Prisma.AppCronJobWhereInput;

/**
 * A move is fenced by revision: the job first leaves its Server's document, and only once that Server acknowledged it
 * does it join the new Server's, at a raised epoch. A lost Server's jobs move only by the lease rule
 * (`takeOverFromLost`).
 */
class CronJobPlacementService {
    /**
     * Of those with a Cron job, or a Server that still owns one; there is nothing to place on any other. A Compute held
     * after a restore of the control plane waits: its jobs' owners and epochs are only known once its Agents reported
     * them.
     */
    async reconcileAll() {
        const computes = await dataAccess.client.compute.findMany({
            where: {
                status: { not: "DECOMMISSIONING" },
                restoreHeldSince: null,
                OR: [
                    { environments: { some: { apps: { some: { ...JOB_APPS, cronJobs: { some: {} } } } } } },
                    { nodes: { some: { ownedWorkloads: { some: { workload: { startsWith: CRON } } } } } },
                ],
            },
            select: { id: true },
        });
        for (const { id } of computes) {
            await this.reconcile(id).catch((error: unknown) => {
                console.error(`[Cron jobs] The Cron jobs of Compute ${id} were not placed.`, error);
            });
        }
    }

    async reconcile(computeId: string) {
        const touched = new Set<string>(
            await placementService.withPlacement(computeId, async (tx, state) => {
                const jobs = await this.assigned(tx, computeId);
                const moves = jobAssignment(state.servers, jobs);
                const serverIds = new Set(state.servers.map(({ id }) => id));
                const changed = await this.forgetGone(
                    tx,
                    computeId,
                    jobs.map(({ jobId }) => cronWorkload(jobId)),
                );
                for (const move of moves) {
                    const workload = cronWorkload(move.jobId);
                    if (move.from === move.to) {
                        await tx.workloadOwnership.update({ where: { workload }, data: { movingTo: null } });
                        changed.push(move.to);
                    } else if (move.from === null || !serverIds.has(move.from)) {
                        await assignOwnership(tx, workload, move.to, null, new Date());
                        changed.push(move.to);
                    } else {
                        await tx.workloadOwnership.update({ where: { workload }, data: { movingTo: move.to } });
                        changed.push(move.from);
                    }
                }
                return changed;
            }),
        );
        await workloadDesiredService.publish([...touched]);
        for (const serverId of await this.finishMoves(computeId)) touched.add(serverId);
        const owners = await dataAccess.client.workloadOwnership.findMany({
            where: { workload: { startsWith: CRON }, server: { computeId } },
            select: { serverId: true },
            distinct: ["serverId"],
        });
        await workloadDesiredService.publish([...new Set([...touched, ...owners.map(({ serverId }) => serverId)])]);
    }

    private async forgetGone(tx: Transaction, computeId: string, workloads: string[]) {
        const gone = await tx.workloadOwnership.findMany({
            where: { workload: { startsWith: CRON, notIn: workloads }, server: { computeId } },
            select: { workload: true, serverId: true },
        });
        await tx.workloadOwnership.deleteMany({ where: { workload: { in: gone.map(({ workload }) => workload) } } });
        return gone.map(({ serverId }) => serverId);
    }

    async reconcileForApp(appId: string) {
        const app = await dataAccess.client.app.findUnique({
            where: { id: appId },
            select: { environment: { select: { computeId: true } } },
        });
        if (app) await this.reconcile(app.environment.computeId);
    }

    private async assigned(tx: Transaction, computeId: string): Promise<AssignedJob[]> {
        const jobs = await tx.appCronJob.findMany({ where: computeJobs(computeId), select: { id: true, appId: true } });
        const rows = await tx.workloadOwnership.findMany({
            where: { workload: { in: jobs.map(({ id }) => cronWorkload(id)) } },
            select: { workload: true, serverId: true, movingTo: true },
        });
        const owned = new Map(rows.map((row) => [row.workload, row]));
        const sealed = await sealedServers(
            tx,
            jobs.map(({ appId }) => appId),
        );
        return jobs.map(({ id, appId }) => {
            const row = owned.get(cronWorkload(id));
            return {
                jobId: id,
                serverId: row?.serverId ?? null,
                movingTo: row?.movingTo ?? null,
                sealedOn: sealed.get(appId) ?? null,
            };
        });
    }

    private async finishMoves(computeId: string): Promise<string[]> {
        const moving = await dataAccess.client.workloadOwnership.findMany({
            where: { workload: { startsWith: CRON }, movingTo: { not: null }, server: { computeId } },
            select: { workload: true, serverId: true, movingTo: true },
        });
        const acknowledged = new Map<string, boolean>();
        for (const { serverId } of moving) {
            if (acknowledged.has(serverId)) continue;
            const [server, desired] = await Promise.all([
                dataAccess.client.computeNode.findUnique({
                    where: { id: serverId },
                    select: { workloadsAppliedRevision: true },
                }),
                workloadDesiredService.desiredFor(serverId),
            ]);
            acknowledged.set(serverId, server?.workloadsAppliedRevision === desired.revision);
        }
        const ready = moving.filter(({ serverId }) => acknowledged.get(serverId));
        if (ready.length === 0) return [];
        return placementService.withPlacement(computeId, async (tx) => {
            const moved: string[] = [];
            for (const { workload, serverId, movingTo } of ready) {
                // Another pass may have ended or called off the move meanwhile.
                const { count } = await tx.workloadOwnership.updateMany({
                    where: { workload, serverId, movingTo },
                    data: { movingTo: null },
                });
                if (count === 0 || !movingTo) continue;
                await assignOwnership(tx, workload, movingTo, serverId, new Date());
                moved.push(movingTo);
            }
            return moved;
        });
    }

    /**
     * Due times come after the verdict's `since`: the lost Server fired none after it. A renewal since the verdict
     * calls the move off: the Server is back.
     */
    async takeOverFromLost(lostServerId: string, context: Omit<LossContext, "kind">): Promise<LossVerdict> {
        const lost = await dataAccess.client.computeNode.findUniqueOrThrow({
            where: { id: lostServerId },
            select: { computeId: true, netTakeover: true, lease: { select: { renewedAt: true } } },
        });
        // After a restore of the control plane, the jobs' owners are known only once every Agent reported them.
        if (await controlPlaneRestoreService.held(lost.computeId)) return { decision: "wait", reason: "RESTORED" };
        const verdict = await serverLeaseService.verdict(lostServerId, { ...context, kind: "cron" });
        if (verdict.decision !== "move") return verdict;
        const t0 = lost.lease?.renewedAt.getTime() ?? null;
        const moved = await placementService.withPlacement(lost.computeId, async (tx, state) => {
            // Locked until the move commits, so a renewal either came first and is seen here, or waits and its answer
            // names the document without the jobs. Without a lease row a first renewal could race the move: none is
            // made.
            const [lease] = await tx.$queryRaw<{ renewedAt: Date }[]>`
                SELECT "renewedAt" FROM "server_lease" WHERE "serverId" = ${lostServerId} FOR UPDATE`;
            if (!lease || lease.renewedAt.getTime() !== t0) return null;
            const members = state.servers.filter(({ id }) => lost.netTakeover.includes(id));
            const jobs = (await this.assigned(tx, lost.computeId)).filter(({ serverId }) => serverId === lostServerId);
            const targets: string[] = [];
            for (const move of jobAssignment(members, jobs)) {
                await assignOwnership(tx, cronWorkload(move.jobId), move.to, lostServerId, verdict.since);
                targets.push(move.to);
            }
            return targets;
        });
        if (!moved) return { decision: "wait", reason: "NOT_LOST" };
        await workloadDesiredService.publish(moved);
        return verdict;
    }

    /** Its Server's next document stops any Run of it. */
    async release(tx: Transaction, jobId: string) {
        const row = await tx.workloadOwnership.findUnique({ where: { workload: cronWorkload(jobId) } });
        if (!row) return [];
        await tx.workloadOwnership.delete({ where: { workload: row.workload } });
        return [row.serverId];
    }

    async ownerOf(jobId: string) {
        return dataAccess.client.workloadOwnership.findUnique({
            where: { workload: cronWorkload(jobId) },
            select: { serverId: true, movingTo: true },
        });
    }
}

async function sealedServers(tx: Transaction, appIds: string[]) {
    const rollouts = await tx.rollout.findMany({
        where: { id: { in: await newestRolloutIds(tx, appIds, "accepted") } },
        select: { appId: true, deployment: { select: { sealedArtifacts: { select: { serverId: true } } } } },
    });
    return new Map(
        rollouts.map(({ appId, deployment }) => [
            appId,
            new Set(deployment.sealedArtifacts.map(({ serverId }) => serverId)),
        ]),
    );
}

const cronJobPlacementService = new CronJobPlacementService();
export default cronJobPlacementService;
