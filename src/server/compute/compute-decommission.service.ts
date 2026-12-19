import type { ComputeNodeCleanupTask, Prisma } from "@prisma/client";
import { dateFormat } from "@/shared/format/date";
import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import { DELETED_BACKUPS_KEPT_MS, keptUntil } from "../backups/backup-policy.utils";
import cloudflareDomainService from "../domains/cloudflare-domain.service";
import generatedDomainService from "../domains/generated-domain.service";
import drainService from "../runtime/drain.service";
import { databaseNow } from "../utils/database-now.utils";
import type { Lease } from "../utils/lease.utils";
import { liveChanges } from "../utils/live-changes.utils";
import { isAgentSilent } from "./agent-liveness.utils";
import agentSessionService from "./agent-session.service";
import computeServerService from "./compute-server.service";
import entranceService from "./entrance.service";
import { signalNodeWork } from "./node-work-signal.utils";
import { computeOutage, SERVER_FORGET_FACTS, serverForgettable } from "./server-connection.utils";
import { forgetRefusal, holdingRefusal } from "./server-forget.utils";
import serverMeshService from "./server-mesh.service";

type DecommissionMode = "UNINSTALL" | "FORGET" | "CANCEL_SETUP";
type CleanupTask = Pick<ComputeNodeCleanupTask, "id" | "startedAt">;
export const MAX_CLEANUP_ATTEMPTS = 5;

export class CleanupTaskMovedOnError extends Error {
    constructor(message: string) {
        super(message);
        this.name = CleanupTaskMovedOnError.name;
    }
}

/** The Server is gone whether or not the replan worked yet. */
async function replanMesh(computeId: string) {
    try {
        await serverMeshService.replan(computeId);
    } catch (error) {
        console.error(`[Mesh] Compute ${computeId} was not replanned after a removal.`, error);
    }
}

class ComputeDecommissionService {
    async deleteByIdForOrganization(
        organizationId: string,
        computeId: string,
        confirmationName: string,
    ): Promise<boolean> {
        const compute = await dataAccess.client.compute.findFirst({
            where: { id: computeId, organizationId },
            select: { name: true },
        });
        if (!compute) return false;
        await this.assertRemovable(organizationId, computeId, compute.name, confirmationName);
        return this.forgetCompute(organizationId, computeId);
    }

    private async assertRemovable(
        organizationId: string,
        computeId: string,
        computeName: string,
        confirmationName: string,
    ) {
        if (confirmationName !== computeName) {
            throw new ServiceException("Enter the Compute name exactly to confirm removal.");
        }
        const environmentCount = await dataAccess.client.environment.count({ where: { organizationId, computeId } });
        if (environmentCount > 0) {
            throw new ServiceException("Move or remove this Compute's Environments before removing the Compute.");
        }
        const kept = await this.backupsKeptUntil(organizationId, computeId);
        if (kept) {
            throw new ServiceException(
                `Backups of databases deleted from this Compute stay restorable until ${dateFormat("UTC").formatDate(kept)}. Remove the Compute after that.`,
            );
        }
    }

    /** Removing the Compute removes its schedules' records, and with them the keys the Backups decrypt with. */
    private async backupsKeptUntil(organizationId: string, computeId: string): Promise<Date | null> {
        const kept = await dataAccess.client.backupPolicy.findFirst({
            where: {
                organizationId,
                computeId,
                kind: { not: "VOLUME" },
                deletedAt: { gt: new Date(Date.now() - DELETED_BACKUPS_KEPT_MS) },
                runs: { some: { artifact: { deletedAt: null, completedAt: { not: null } } } },
            },
            orderBy: { deletedAt: "desc" },
            select: { deletedAt: true },
        });
        return kept?.deletedAt ? keptUntil(kept.deletedAt) : null;
    }

    private async removalCompute(organizationId: string, computeId: string) {
        const compute = await dataAccess.client.compute.findFirst({
            where: { id: computeId, organizationId },
            include: {
                nodes: { include: { cleanupTask: true } },
                decommission: true,
                registrationTokens: { where: { usedAt: { not: null } }, take: 1, select: { id: true } },
            },
        });
        if (!compute) throw new ServiceException("Compute not found.");
        return compute;
    }

    private removalKind(compute: Awaited<ReturnType<ComputeDecommissionService["removalCompute"]>>) {
        if (compute.nodes.length > 0) return "MANAGED" as const;
        if (
            compute.status === "CONNECTING" &&
            !compute.agentEnrolledAt &&
            !compute.agentCredentialHash &&
            compute.registrationTokens.length === 0
        )
            return "DRAFT" as const;
        return "UNMANAGED" as const;
    }

    async getRemovalContext(organizationId: string, computeId: string) {
        const [compute, environmentCount, backupsKeptUntil] = await Promise.all([
            this.removalCompute(organizationId, computeId),
            dataAccess.client.environment.count({ where: { organizationId, computeId } }),
            this.backupsKeptUntil(organizationId, computeId),
        ]);
        return {
            kind: this.removalKind(compute),
            environmentCount,
            backupsKeptUntil: backupsKeptUntil?.toISOString() ?? null,
        };
    }

    async requestCompute(
        organizationId: string,
        computeId: string,
        confirmationName: string,
        mode: DecommissionMode,
        eraseData: boolean,
    ) {
        const compute = await this.removalCompute(organizationId, computeId);
        await this.assertRemovable(organizationId, computeId, compute.name, confirmationName);
        const kind = this.removalKind(compute);
        if (mode === "CANCEL_SETUP" && kind !== "DRAFT") {
            throw new ServiceException("Setup moved on. Close this and open it again.");
        }
        if (mode === "FORGET" || kind === "DRAFT") {
            await this.forgetCompute(organizationId, computeId);
            return { deleted: true };
        }
        if (
            compute.decommission?.status === "PARTIAL" &&
            compute.nodes.length > 0 &&
            compute.nodes.every((node) => node.cleanupTask?.status === "SUCCEEDED")
        ) {
            await this.finalizeCompute(computeId);
            return { deleted: true };
        }
        if (compute.decommission && ["PENDING", "RUNNING", "PARTIAL"].includes(compute.decommission.status)) {
            return { deleted: false };
        }
        if (compute.nodes.length === 0) {
            throw new ServiceException(
                "These Servers can't be reached. Use Forget Compute, then clean them up by hand.",
            );
        }
        await dataAccess.client.$transaction(async (transaction) => {
            await transaction.computeDecommission.upsert({
                where: { computeId },
                create: { computeId, mode, eraseData, status: "RUNNING" },
                update: { mode, eraseData, status: "RUNNING", completedAt: null, lastError: null },
            });
            for (const node of compute.nodes) {
                // Writes inside one interactive transaction, which runs a single connection one query at a time
                await this.queueNodeCleanup(transaction, node.id, eraseData);
            }
            await transaction.compute.update({ where: { id: computeId }, data: { status: "DECOMMISSIONING" } });
        });
        for (const { id } of compute.nodes) signalNodeWork(id);
        this.refreshServers(computeId);
        return { deleted: false };
    }

    private async queueNodeCleanup(transaction: Prisma.TransactionClient, nodeId: string, eraseData: boolean) {
        await transaction.computeNode.update({
            where: { id: nodeId },
            data: { status: "DECOMMISSIONING", lastError: null },
        });
        await transaction.computeNodeCleanupTask.upsert({
            where: { nodeId: nodeId },
            create: { nodeId: nodeId, mode: "UNINSTALL", eraseData, status: "PENDING" },
            update: {
                mode: "UNINSTALL",
                eraseData,
                status: "PENDING",
                attempts: 0,
                leaseExpiresAt: null,
                startedAt: null,
                completedAt: null,
                lastError: null,
            },
        });
    }

    /** The worker moves its Apps, Volumes and Cron jobs to other Servers before its Agent may lease the uninstall. */
    async requestNode(organizationId: string, computeId: string, nodeName: string, eraseData: boolean) {
        const node = await computeServerService.withServerChangeLock(computeId, (lease) =>
            this.reserveRemoval(lease, organizationId, computeId, nodeName),
        );
        try {
            // A Server whose install never finished runs nothing to move first.
            if (node.cleanupTask?.status === "FAILED" || node.status === "ENROLLING") {
                await dataAccess.client.$transaction(async (transaction) => {
                    await this.queueNodeCleanup(transaction, node.id, eraseData);
                });
                signalNodeWork(node.id);
                return;
            }
            // Stop sending visitors here first, so no request meets a Server going away.
            await this.publishAddresses(computeId, "before removal");
            await drainService.start(computeId, node.id);
            await dataAccess.client.computeNodeCleanupTask.upsert({
                where: { nodeId: node.id },
                create: { nodeId: node.id, mode: "DRAIN", eraseData, status: "PENDING" },
                update: { mode: "DRAIN", eraseData, status: "PENDING", attempts: 0, lastError: null },
            });
        } finally {
            this.refreshServers(computeId);
        }
    }

    /** A drain that cannot finish stops the removal, saying why, and the Server takes Apps again. */
    async advanceDrains() {
        const tasks = await dataAccess.client.computeNodeCleanupTask.findMany({
            where: { mode: "DRAIN" },
            select: { id: true, node: { select: { id: true, computeId: true, name: true } } },
        });
        for (const { id, node } of tasks) {
            await this.advanceDrain(id, node).catch((error: unknown) =>
                console.error(`[Compute] The drain of ${node.name} did not advance.`, error),
            );
        }
    }

    private async advanceDrain(taskId: string, node: { id: string; computeId: string }) {
        const progress = await drainService.progress(node.computeId, node.id, { moveVolumes: true });
        if (progress.done) {
            // The Agent leases any task it finds, so the uninstall is queued only once the Server is empty.
            await dataAccess.client.computeNodeCleanupTask.updateMany({
                where: { id: taskId, mode: "DRAIN" },
                data: { mode: "UNINSTALL", status: "PENDING", attempts: 0, lastError: null },
            });
            signalNodeWork(node.id);
        } else if (progress.failed) {
            await this.stopRemoval(node, progress.failed);
        }
        this.refreshServers(node.computeId);
    }

    /**
     * A cleanup whose Server DNS may still send visitors to is leased only once that is over, which nothing reports,
     * and one whose signal was lost waits for the next delivery. Every Compute's without a `computeId`.
     */
    async deliverWaiting(computeId?: string) {
        const waiting = await dataAccess.client.computeNodeCleanupTask.findMany({
            where: {
                status: "PENDING",
                mode: { not: "DRAIN" },
                node: { computeId, agentSessions: { some: { closedAt: null } } },
            },
            select: { nodeId: true },
        });
        for (const { nodeId } of waiting) signalNodeWork(nodeId);
    }

    /** What moved stays where it went. */
    private async stopRemoval(node: { id: string; computeId: string }, reason: string | null) {
        const stopped = await dataAccess.client.$transaction(async (transaction) => {
            const { count } = await transaction.computeNodeCleanupTask.deleteMany({
                where: { nodeId: node.id, mode: "DRAIN" },
            });
            if (count === 0) return false;
            await transaction.computeNode.update({
                where: { id: node.id },
                data: { status: "ACTIVE", lastError: reason?.slice(0, 1000) ?? null },
            });
            return true;
        });
        if (!stopped) return;
        await drainService.stop(node.computeId, node.id);
        await this.publishAddresses(node.computeId, "after a stopped removal");
    }

    /** Runs inside withServerChangeLock. */
    private async reserveRemoval(lease: Lease, organizationId: string, computeId: string, nodeName: string) {
        const compute = await dataAccess.client.compute.findFirst({
            where: { id: computeId, organizationId },
            include: { nodes: { include: { cleanupTask: true } } },
        });
        if (!compute) throw new ServiceException("Compute not found.");
        const node = compute.nodes.find((candidate) => candidate.name === nodeName);
        if (!node) throw new ServiceException("Server not found.");
        if (node.cleanupTask && node.cleanupTask.status !== "FAILED") {
            throw new ServiceException("Cleanup of this Server is already under way.");
        }
        if (node.cleanupTask) return node;
        if (node.status !== "ENROLLING")
            await computeServerService.assertAppsCanLeave(organizationId, computeId, nodeName);
        await lease.fenced((transaction) =>
            transaction.computeNode.update({
                where: { id: node.id },
                data: { status: "DECOMMISSIONING", lastError: null },
            }),
        );
        return node;
    }

    /** A Server whose software Fastploy started removing, or one of a Compute being decommissioned, cannot be kept. */
    async keepNode(organizationId: string, computeId: string, nodeName: string) {
        await computeServerService.withServerChangeLock(computeId, async (lease) => {
            const node = await dataAccess.client.computeNode.findFirst({
                where: { computeId, name: nodeName, compute: { organizationId } },
                include: { cleanupTask: true, compute: { select: { decommission: { select: { id: true } } } } },
            });
            if (!node) throw new ServiceException("Server not found.");
            if (node.compute.decommission) throw new ServiceException("This Compute is being decommissioned.");
            if (node.cleanupTask?.mode === "DRAIN") return this.stopRemoval(node, null);
            if (node.cleanupTask)
                throw new ServiceException(
                    "Fastploy already started removing this Server's software. Retry its cleanup, or forget it.",
                );
            if (!node.lastError) throw new ServiceException("This Server has no stopped removal to recover from.");
            await lease.fenced((transaction) =>
                transaction.computeNode.update({
                    where: { id: node.id },
                    data: { status: "ACTIVE", lastError: null, schedulable: true },
                }),
            );
        });
        this.refreshServers(computeId);
    }

    private async publishAddresses(computeId: string, moment: string) {
        await entranceService
            .publish(computeId)
            .catch((error) => console.warn(`[Compute] Entrances not published ${moment}`, error));
    }

    async taskFor(nodeId: string) {
        return dataAccess.client.computeNodeCleanupTask.findUnique({
            where: { nodeId },
            select: { id: true, status: true, attempts: true, mode: true, eraseData: true, updatedAt: true },
        });
    }

    async leaseTaskFor(node: { id: string }) {
        const task = await dataAccess.client.computeNodeCleanupTask.findUnique({ where: { nodeId: node.id } });
        // A Server still draining keeps its software until its Apps left it.
        if (!task || task.status === "SUCCEEDED" || task.mode === "DRAIN") return null;
        if (task.attempts >= MAX_CLEANUP_ATTEMPTS) return null;
        const now = new Date();
        if (task.status === "RUNNING" && task.leaseExpiresAt && task.leaseExpiresAt > now) return null;
        // Cleanup stops the Server's proxy: only once no resolver sends visitors there.
        if (!(await entranceService.mayLeave(node.id, now))) return null;
        const leased = await this.lease(dataAccess.client, task, now);
        if (leased.count !== 1) return null;
        return {
            id: task.id,
            mode: task.mode,
            eraseData: task.eraseData,
        };
    }

    private async lease(client: Prisma.TransactionClient, task: CleanupTask, now: Date) {
        return client.computeNodeCleanupTask.updateMany({
            where: {
                id: task.id,
                attempts: { lt: MAX_CLEANUP_ATTEMPTS },
                OR: [{ status: { in: ["PENDING", "FAILED"] } }, { status: "RUNNING", leaseExpiresAt: { lte: now } }],
            },
            data: {
                status: "RUNNING",
                attempts: { increment: 1 },
                startedAt: task.startedAt ?? now,
                leaseExpiresAt: new Date(now.getTime() + 5 * 60 * 1000),
                lastError: null,
            },
        });
    }

    async completeTaskFor(
        node: { id: string; computeId: string },
        taskId: string,
        phase: "UNINSTALLED" | "FINALIZED" | "FAILED",
        error?: string,
    ) {
        const task = await dataAccess.client.computeNodeCleanupTask.findFirst({
            where: { id: taskId, nodeId: node.id },
        });
        if (!task) throw new CleanupTaskMovedOnError("Cleanup task is unavailable.");
        if (phase === "UNINSTALLED" && task.mode === "FINALIZE") return;
        if (phase === "FINALIZED" && task.status === "SUCCEEDED") return;
        if (task.status !== "RUNNING") throw new CleanupTaskMovedOnError("Cleanup task is unavailable.");
        if (phase === "UNINSTALLED" && task.mode !== "UNINSTALL")
            throw new CleanupTaskMovedOnError("Cleanup phase is invalid.");
        if (phase === "FINALIZED" && task.mode !== "FINALIZE")
            throw new CleanupTaskMovedOnError("Cleanup phase is invalid.");
        // Only from the lease it was read in: a result told twice, or late, never resets a task re-leased meanwhile.
        const leased = { id: task.id, status: "RUNNING", mode: task.mode, attempts: task.attempts };
        try {
            if (phase === "UNINSTALLED") {
                await dataAccess.client.computeNodeCleanupTask.updateMany({
                    where: leased,
                    data: {
                        mode: "FINALIZE",
                        status: "PENDING",
                        attempts: 0,
                        leaseExpiresAt: null,
                        completedAt: null,
                        lastError: null,
                    },
                });
                signalNodeWork(node.id);
                return;
            }
            await this.recordCleanupOutcome(node, leased, phase === "FAILED" ? (error ?? "Cleanup failed.") : null);
        } finally {
            this.refreshServers(node.computeId);
        }
    }

    private async recordCleanupOutcome(
        node: { id: string; computeId: string },
        leased: { id: string; status: string; mode: string; attempts: number },
        error: string | null,
    ) {
        const lastError = error === null ? null : error.slice(0, 1000);
        const moved = await dataAccess.client.$transaction(async (transaction) => {
            const { count } = await transaction.computeNodeCleanupTask.updateMany({
                where: leased,
                data: {
                    status: lastError === null ? "SUCCEEDED" : "FAILED",
                    completedAt: lastError === null ? new Date() : null,
                    leaseExpiresAt: null,
                    lastError,
                },
            });
            if (count === 0) return false;
            await transaction.computeNode.update({
                where: { id: node.id },
                data: { status: lastError === null ? "CLEANED" : "ERROR", lastError },
            });
            return true;
        });
        if (moved && lastError !== null) {
            await dataAccess.client.computeDecommission.updateMany({
                where: { computeId: node.computeId },
                data: { status: "PARTIAL", lastError: "One or more Servers could not be cleaned." },
            });
        }
    }

    /** Uses up its attempts: trying again cannot help until the Agent can. */
    async refuseTask(node: { id: string; computeId: string }, taskId: string, reason: string) {
        try {
            await dataAccess.client.$transaction(async (transaction) => {
                const { count } = await transaction.computeNodeCleanupTask.updateMany({
                    where: { id: taskId, nodeId: node.id, status: { in: ["PENDING", "FAILED"] } },
                    data: { status: "FAILED", attempts: MAX_CLEANUP_ATTEMPTS, leaseExpiresAt: null, lastError: reason },
                });
                if (count === 0) return;
                await transaction.computeNode.update({
                    where: { id: node.id },
                    data: { status: "ERROR", lastError: reason },
                });
                await transaction.computeDecommission.updateMany({
                    where: { computeId: node.computeId },
                    data: { status: "PARTIAL", lastError: "One or more Servers could not be cleaned." },
                });
            });
        } finally {
            this.refreshServers(node.computeId);
        }
    }

    async reconcileCompletedTasks() {
        const completedBefore = new Date(Date.now() - 30_000);
        const nodes = await dataAccess.client.computeNode.findMany({
            where: { cleanupTask: { status: "SUCCEEDED", completedAt: { lt: completedBefore } } },
            select: {
                id: true,
                computeId: true,
                name: true,
                privateIp: true,
                compute: { select: { decommission: { select: { id: true } } } },
            },
        });
        const decommissioning = new Set(
            nodes.filter((node) => node.compute.decommission).map((node) => node.computeId),
        );
        await mapConcurrent([...decommissioning], 4, (computeId) =>
            this.finalizeCleanedCompute(computeId).catch((error) =>
                console.error(`[Compute] Decommission of Compute ${computeId} not finalized`, error),
            ),
        );
        for (const node of nodes.filter((candidate) => !candidate.compute.decommission)) {
            await this.forgetCleanedNode(node).catch((error) =>
                console.error(`[Compute] Cleaned Server ${node.name} not removed`, error),
            );
        }
    }

    private async finalizeCleanedCompute(computeId: string) {
        const remaining = await dataAccess.client.computeNodeCleanupTask.count({
            where: { node: { computeId }, status: { not: "SUCCEEDED" } },
        });
        if (remaining === 0) await this.finalizeCompute(computeId);
    }

    private async forgetCleanedNode(node: { id: string; computeId: string; name: string }) {
        // Deleting the row deletes its sessions' rows, which would leave the session live on its gateway.
        await agentSessionService.closeServer(node.id, "removed");
        await dataAccess.client.computeNode.deleteMany({ where: { id: node.id } });
        await replanMesh(node.computeId);
        this.refreshServers(node.computeId);
    }

    async getState(organizationId: string, computeId: string) {
        const compute = await dataAccess.client.compute.findFirst({
            where: { id: computeId, organizationId },
            include: { decommission: true, nodes: { include: { cleanupTask: true } } },
        });
        if (!compute)
            return {
                status: "SUCCEEDED" as const,
                totalNodes: 0,
                cleanedNodes: 0,
                failedNodes: 0,
                pendingNodes: 0,
                lastError: null,
                nodes: [],
            };
        const tasks = compute.nodes.map((node) => node.cleanupTask).filter((task) => task !== null);
        return {
            status: (compute.decommission?.status ?? "NONE") as
                | "NONE"
                | "PENDING"
                | "RUNNING"
                | "PARTIAL"
                | "SUCCEEDED",
            totalNodes: tasks.length,
            cleanedNodes: tasks.filter((task) => task.status === "SUCCEEDED").length,
            failedNodes: tasks.filter((task) => task.status === "FAILED").length,
            pendingNodes: tasks.filter((task) => task.status === "PENDING" || task.status === "RUNNING").length,
            lastError: compute.decommission?.lastError,
            nodes: compute.nodes.map((node) => ({
                name: node.name,
                status: node.status,
                phase: node.cleanupTask?.mode,
                attempts: node.cleanupTask?.attempts ?? 0,
                lastError: node.cleanupTask?.lastError ?? node.lastError,
                silent: node.cleanupTask?.status === "PENDING" && isAgentSilent(node.lastSeenAt),
            })),
        };
    }

    async retryCompute(organizationId: string, computeId: string) {
        const compute = await dataAccess.client.compute.findFirst({ where: { id: computeId, organizationId } });
        if (!compute) throw new ServiceException("Compute not found.");
        await dataAccess.client.$transaction(async (transaction) => {
            await transaction.computeNodeCleanupTask.updateMany({
                where: { node: { computeId }, status: "FAILED" },
                data: { status: "PENDING", attempts: 0, leaseExpiresAt: null, lastError: null },
            });
            await transaction.computeNode.updateMany({
                where: { computeId, status: "ERROR" },
                data: { status: "DECOMMISSIONING", lastError: null },
            });
            await transaction.computeDecommission.updateMany({
                where: { computeId },
                data: { status: "RUNNING", lastError: null },
            });
        });
        await this.deliverWaiting(computeId);
        this.refreshServers(computeId);
    }

    async retryNode(organizationId: string, computeId: string, nodeName: string) {
        const node = await dataAccess.client.computeNode.findFirst({
            where: { computeId, name: nodeName, compute: { organizationId } },
            include: { cleanupTask: true },
        });
        if (node?.cleanupTask?.status !== "FAILED") {
            throw new ServiceException("Failed Server cleanup task not found.");
        }
        await dataAccess.client.$transaction([
            dataAccess.client.computeNodeCleanupTask.update({
                where: { id: node.cleanupTask.id },
                data: { status: "PENDING", attempts: 0, leaseExpiresAt: null, lastError: null },
            }),
            dataAccess.client.computeNode.update({
                where: { id: node.id },
                data: { status: "DECOMMISSIONING", lastError: null },
            }),
        ]);
        signalNodeWork(node.id);
        this.refreshServers(computeId);
    }

    async forgetNode(organizationId: string, computeId: string, nodeName: string, confirmationName: string) {
        if (nodeName !== confirmationName) throw new ServiceException("Enter the Server name exactly.");
        const servers = await dataAccess.client.computeNode.findMany({
            where: { computeId, compute: { organizationId } },
            select: { id: true, name: true, lossConfirmedAt: true, ...SERVER_FORGET_FACTS },
        });
        const node = servers.find(({ name }) => name === nodeName);
        if (!node) throw new ServiceException("Server not found.");
        const now = await databaseNow();
        const outage = computeOutage(servers, now);
        if (!serverForgettable(node, now, outage)) {
            throw new ServiceException(forgetRefusal(node.name, node.status, outage));
        }
        const others = servers.some(({ id, status }) => id !== node.id && status === "ACTIVE");
        await this.refuseWhileHolding(node, others);
        await agentSessionService.closeServer(node.id, "removed");
        await dataAccess.client.$transaction(async (transaction) => {
            // A session opened since would go with the row and stay live on its gateway: the Server is back.
            const { count } = await transaction.computeNode.deleteMany({
                where: { id: node.id, agentSessions: { none: { closedAt: null } } },
            });
            if (count === 0) throw new ServiceException(`${node.name} connected again, so it was not forgotten.`);
            // A move away from it waits for nothing more: the Server is gone and will never acknowledge it.
            await transaction.workloadOwnership.updateMany({
                where: { movedFrom: node.id },
                data: { movedFrom: null },
            });
        });
        await replanMesh(computeId);
        await this.entrancesAfterForgetting(computeId);
        this.refreshServers(computeId);
    }

    /**
     * Its ownership would go with its row and the work start elsewhere at once, while the Server, unreachable but maybe
     * running, could run it for up to L + P + G (130 s) more; its Volumes would be left READY on no Server. The work
     * leaves it only by the lease rule, by Restore on another Server, or with its job, database, App or Volume.
     */
    private async refuseWhileHolding(
        node: { id: string; name: string; lostAt: Date | null; lossConfirmedAt: Date | null },
        others: boolean,
    ) {
        const owned = (prefix: string) =>
            dataAccess.client.workloadOwnership.count({
                where: { serverId: node.id, workload: { startsWith: prefix } },
            });
        const volumes = await dataAccess.client.appVolume.findMany({
            where: { serverId: node.id },
            select: { app: { select: { name: true } } },
        });
        const held = {
            jobs: (await owned("cron:")) ?? 0,
            databases: (await owned("postgres:")) ?? 0,
            apps: [...new Set(volumes.map(({ app }) => app.name))].sort(),
        };
        const refusal = holdingRefusal(node.name, held, {
            movable: others && !!node.lostAt,
            restorable: others && !!node.lossConfirmedAt,
        });
        if (refusal) throw new ServiceException(refusal);
    }

    /**
     * Without a Web traffic Server left, DNS would keep sending visitors to the forgotten one, and publishing never
     * empties the list; otherwise it lists the Servers left.
     */
    private async entrancesAfterForgetting(computeId: string) {
        const entrances = await dataAccess.client.computeNode.count({
            where: { computeId, status: "ACTIVE", roles: { has: "ingress" } },
        });
        if (entrances > 0) return this.publishAddresses(computeId, "after forgetting a Server");
        try {
            await dataAccess.client.compute.update({
                where: { id: computeId },
                data: { entranceAddresses: [], entranceDnsPending: false },
            });
            await generatedDomainService.unpublishCompute(computeId);
            await cloudflareDomainService.syncCompute(computeId);
        } catch (error) {
            console.warn(`[Compute] DNS of Compute ${computeId} not emptied after forgetting its last entrance`, error);
        }
    }

    private async finalizeCompute(computeId: string) {
        const compute = await dataAccess.client.compute.findUnique({
            where: { id: computeId },
            select: { organizationId: true },
        });
        if (!compute) return;
        try {
            await this.detachCompute(computeId);
            await dataAccess.client.compute.delete({ where: { id: computeId } });
        } catch (error) {
            await dataAccess.client.computeDecommission.update({
                where: { computeId },
                data: {
                    status: "PARTIAL",
                    lastError: error instanceof Error ? error.message.slice(0, 1000) : "Final cleanup failed.",
                },
            });
            throw error;
        } finally {
            this.refreshServers(computeId);
        }
    }

    private async forgetCompute(organizationId: string, computeId: string) {
        await this.detachCompute(computeId);
        try {
            const deleted = await dataAccess.client.compute.deleteMany({ where: { id: computeId, organizationId } });
            return deleted.count === 1;
        } finally {
            this.refreshServers(computeId);
        }
    }

    /** Deleting its rows would leave its Servers' sessions live on their gateways. */
    private async detachCompute(computeId: string) {
        await generatedDomainService.unpublishCompute(computeId);
        await cloudflareDomainService.detachCompute(computeId);
        await agentSessionService.closeCompute(computeId);
    }

    private refreshServers(computeId: string) {
        liveChanges.publish({ topic: "compute", id: computeId });
    }
}

const computeDecommissionService = new ComputeDecommissionService();
export default computeDecommissionService;
