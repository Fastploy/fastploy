import { randomUUID } from "node:crypto";
import type { Prisma, ServerLossRecovery } from "@prisma/client";
import { volumeReturnResultZodModel } from "@/shared/agent-protocol/v1/work";
import type { ServerLossModel } from "@/shared/model/server-loss.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import type { LostServer } from "../alerts/runtime-alerts.service";
import { restoreRunChanged } from "../backups/backup-live.utils";
import backupStorageService from "../backups/backup-storage.service";
import databaseRestoreService from "../backups/database-restore.service";
import postgresPhysicalRestoreService from "../backups/postgres-physical-restore.service";
import restoreRoomService from "../backups/restore-room.service";
import { enlargedWords } from "../backups/restore-room.utils";
import volumeRestoreService from "../backups/volume-restore.service";
import { startWalGeneration } from "../backups/wal-generation.utils";
import { signalNodeWork } from "../compute/node-work-signal.utils";
import appDeploymentService from "../deployments/app-deployment.service";
import { redeployAsLastRan } from "../deployments/redeploy-as-last-ran.utils";
import { CryptoUtils } from "../utils/crypto.utils";
import { KeyedQueue } from "../utils/keyed-queue.utils";
import { liveChanges } from "../utils/live-changes.utils";
import controlPlaneRestoreService from "./control-plane-restore.service";
import netConfigService from "./net-config.service";
import serverLeaseService from "./server-lease.service";
import volumeService from "./volume.service";
import { imageBytes, restoredMegabytes } from "./volume.utils";
import volumeMoveService from "./volume-move.service";
import { targetRefusal } from "./volume-move.utils";
import {
    type ArchiveEvidence,
    archiveLagged,
    archiveLaggedWords,
    archiveUnreadWords,
    bestTarget,
    type Candidate,
    chooseSource,
    DEPLOY_WAIT_MS,
    hasSwapped,
    lostWindowWords,
    newestTime,
    noTargetWords,
    OPEN_PHASES,
    oldestDataTime,
    RETURNED_KEPT_MS,
    type RecoveryPhase,
    type RecoverySourceKind,
    relocationTurn,
    relocationTurnWords,
    relocationWaitWords,
    restoredDataWords,
    SWAPPED_PHASES,
} from "./volume-relocation.utils";
import workloadDesiredService from "./workload-desired.service";
import { assignOwnership, postgresWorkload, volumeWorkload, withdrawVolume } from "./workload-ownership.utils";

type Transaction = Prisma.TransactionClient;

type OwnershipChanges = {
    assigned: { workload: string; serverId: string; from: string | null }[];
    dropped: { workload: string; serverId: string }[];
};

const POSTGRES_VOLUME_PATH = "/var/lib/fp-postgres";
const CONCURRENCY = 4;
const PHYSICAL_KINDS = ["POSTGRES_PHYSICAL_FULL", "POSTGRES_PHYSICAL_INCREMENTAL"];

const SWAPPED = { volumePhase: "SWAPPED" };
/** A Compute held after a restore of the control plane waits, as all that moves between its Servers does. */
const TO_GIVE_BACK = {
    returnedAt: null,
    server: { compute: { restoreHeldSince: null } },
    recovery: { phase: "FAILED", restores: { none: SWAPPED } },
} satisfies Prisma.ReturnedVolumeWhereInput;
/** A restore that failed after its swap left the App on its new Server. */
const TO_RETURN = {
    returnedAt: null,
    OR: [
        { recoveryId: null },
        { recovery: { phase: { in: SWAPPED_PHASES } } },
        { recovery: { phase: "FAILED", restores: { some: SWAPPED } } },
    ],
} satisfies Prisma.ReturnedVolumeWhereInput;

export type ReturnWork =
    | { kind: "volume.return"; source: string; payload: { volume: string } }
    | { kind: "volume.delete"; source: string; payload: { volume: string } };

type PlannedVolume = {
    id: string;
    appId: string;
    appName: string;
    containerMountPath: string;
    handle: string;
    size: number;
    imageSize: number | null;
    /** The size in MB of its image on its new Server, larger than the Volume when its restore needs the room. */
    restoredSize: number;
    source: { kind: RecoverySourceKind; artifactId: string | null; at: Date | null };
    /** A Continuous PostgreSQL's; undefined while its archive can't be read. */
    archive?: ArchiveEvidence;
};

type Plan = {
    organizationId: string;
    computeId: string;
    environmentId: string;
    lost: { id: string; name: string; t0: Date; confirmed: boolean } | null;
    refusal: string | null;
    apps: { id: string; name: string }[];
    volumes: PlannedVolume[];
    targets: { id: string; name: string; roomBytes: number | null; refusal: string | null }[];
    /** What the group's Volumes take on a Server. */
    neededBytes: number;
};

const megabytesOf = ({ size, imageSize }: { size: number; imageSize: number | null }) => Math.max(size, imageSize ?? 0);

const enlargedOf = (
    volume: { containerMountPath: string; size: number; imageSize: number | null },
    restoredSize: number,
) => enlargedWords(volume.containerMountPath, restoredSize, megabytesOf(volume));

const recoveryView = {
    id: true,
    kind: true,
    phase: true,
    error: true,
    lostAt: true,
    lostServerName: true,
    lostServerId: true,
    targetServerId: true,
    dataUpTo: true,
    lastCommitAt: true,
    completeUntil: true,
    createdAt: true,
    finishedAt: true,
    restores: { select: { volumePhase: true } },
} satisfies Prisma.ServerLossRecoverySelect;

/**
 * Nothing committed is lost silently and nothing runs twice. Only a Continuous PostgreSQL relocates by itself, under
 * the lease rule, when its archive was confirmed whole less than 5 minutes before T0; everything else waits for a person.
 * The old copies are quarantined while a restore is open and for good once it swapped: the lost Server's peers answer "moved"
 * for each, and once back it drops them before starting anything. A restore that ended before its swap gives them back.
 */
class VolumeRelocationService {
    private readonly turns = new KeyedQueue();

    async optionsFor(organizationId: string, appId: string): Promise<ServerLossModel> {
        const plan = await this.plan(organizationId, appId);
        const recovery = await dataAccess.client.serverLossRecovery.findFirst({
            where: { appIds: { has: appId } },
            orderBy: { createdAt: "desc" },
            select: recoveryView,
        });
        const target = recovery
            ? await dataAccess.client.computeNode.findUnique({
                  where: { id: recovery.targetServerId },
                  select: { name: true },
              })
            : null;
        const dataUpTo = oldestDataTime(plan.volumes.map(({ source }) => source.at));
        const empty = plan.volumes.some(({ source }) => source.kind === "EMPTY");
        const lastCommitAt = newestTime(plan.volumes.map(({ archive }) => archive?.lastCommitAt));
        return {
            lostServer: plan.lost && { id: plan.lost.id, name: plan.lost.name, lostAt: plan.lost.t0 },
            refusal: plan.refusal,
            apps: plan.apps,
            volumes: plan.volumes.map((volume) => ({
                id: volume.id,
                appName: volume.appName,
                containerMountPath: volume.containerMountPath,
                source: volume.source.kind,
                backupAt: volume.source.at,
                enlarged: volume.restoredSize > megabytesOf(volume) ? enlargedOf(volume, volume.restoredSize) : null,
            })),
            dataUpTo,
            lastCommitAt,
            window: plan.lost
                ? lostWindowWords({ server: plan.lost.name, lostAt: plan.lost.t0, dataUpTo, lastCommitAt, empty })
                : null,
            targets: plan.targets,
            recovery: recovery && {
                ...recovery,
                kind: recovery.kind as "AUTOMATIC" | "RESTORE",
                phase: recovery.phase as RecoveryPhase,
                swapped: hasSwapped(recovery),
                // A database that did not relocate by itself has no target.
                targetServerName: recovery.targetServerId === recovery.lostServerId ? null : (target?.name ?? null),
                lastCommit: recovery.lastCommitAt || recovery.completeUntil ? restoredDataWords(recovery) : null,
            },
        };
    }

    /** The old copies are quarantined at once. */
    async restore(organizationId: string, appId: string, options: { targetServerId?: string; requestedById?: string }) {
        const plan = await this.plan(organizationId, appId);
        if (plan.refusal || !plan.lost) throw new ServiceException(plan.refusal ?? "This App's Server was not lost.");
        const target = options.targetServerId
            ? plan.targets.find(({ id }) => id === options.targetServerId)
            : bestTarget(plan.targets);
        if (!target) throw new ServiceException("Choose a Server of this App's Compute.");
        if (target.refusal) throw new ServiceException(target.refusal);
        return this.begin(plan, target.id, "RESTORE", options.requestedById ?? null);
    }

    /**
     * A database is tried again after a try that changed nothing (relocationTurn). Answers, by App, why the databases
     * not relocated now wait.
     */
    async relocateLost(servers: LostServer[]): Promise<Map<string, string>> {
        const waits = new Map<string, string>();
        for (const server of servers) {
            await this.relocateFrom(server, waits).catch((error: unknown) =>
                console.error(`[Server loss] The databases of ${server.name} were not relocated.`, error),
            );
        }
        return waits;
    }

    private async relocateFrom(server: LostServer, waits: Map<string, string>) {
        const owned = await dataAccess.client.workloadOwnership.findMany({
            where: { serverId: server.id, workload: { startsWith: postgresWorkload("") } },
            select: { workload: true },
        });
        if (owned.length === 0) return;
        const lost = await dataAccess.client.computeNode.findUniqueOrThrow({
            where: { id: server.id },
            select: { computeId: true, netTakeover: true, lease: { select: { renewedAt: true } } },
        });
        if (await controlPlaneRestoreService.held(lost.computeId)) return;
        const { signals, disturbed, observingSince } = server;
        const { verdict, moveAt } = await serverLeaseService.verdictAndMoveAt(server.id, {
            kind: "postgres",
            signals,
            disturbed,
            observingSince,
        });
        const appIds = owned.map(({ workload }) => workload.slice(postgresWorkload("").length));
        const t0 = lost.lease?.renewedAt ?? server.lostAt;
        const movesAfterWait =
            verdict.decision === "wait" && verdict.reason !== "NOT_LOST" && verdict.reason !== "RESTORED";
        if (movesAfterWait) await this.noteWait(appIds, { server, t0, moveAt }, waits);
        if (verdict.decision !== "move") return;
        for (const appId of await this.largestFirst(appIds)) {
            const why = await this.relocateTurn(appId, server, t0, lost.netTakeover);
            if (why) waits.set(appId, why);
        }
    }

    /** Until the lease rule's wait is over, each database says when it moves, or why its earlier try did not. */
    private async noteWait(
        appIds: string[],
        loss: { server: LostServer; t0: Date; moveAt: Date },
        waits: Map<string, string>,
    ) {
        for (const appId of appIds) {
            const turn = await this.pastTurn(appId, loss.server.id, loss.t0);
            // A try waiting for its retry waits for the lease rule too.
            const later = turn.kind === "WAIT" && turn.at < loss.moveAt ? { ...turn, at: loss.moveAt } : turn;
            const why =
                later.kind === "TRY" ? relocationWaitWords(loss.server.name, loss.moveAt) : relocationTurnWords(later);
            if (why) waits.set(appId, why);
        }
    }

    /** Placed largest first, the databases fit where the most room is left more often. */
    private async largestFirst(appIds: string[]) {
        const volumes = await dataAccess.client.appVolume.findMany({
            where: { appId: { in: appIds }, sharedVolumeId: null },
            select: { appId: true, size: true, imageSize: true },
        });
        const bytes = (appId: string) =>
            volumeMoveService.neededBytes(volumes.filter((volume) => volume.appId === appId));
        return appIds.toSorted((a, b) => bytes(b) - bytes(a) || a.localeCompare(b));
    }

    private async relocateTurn(appId: string, server: LostServer, t0: Date, takeover: string[]) {
        const turn = await this.pastTurn(appId, server.id, t0);
        if (turn.kind !== "TRY") return relocationTurnWords(turn);
        return this.relocateDatabase(appId, server, t0, takeover);
    }

    /** By its earlier tries for this loss. */
    private async pastTurn(appId: string, lostServerId: string, t0: Date) {
        const past = await dataAccess.client.serverLossRecovery.findMany({
            where: { appIds: { has: appId }, lostServerId, lostAt: t0 },
            select: {
                kind: true,
                phase: true,
                error: true,
                finishedAt: true,
                restores: { select: { volumePhase: true } },
            },
        });
        return relocationTurn(past, new Date());
    }

    /** Answers why it waits when it does not relocate now. */
    private async relocateDatabase(appId: string, server: LostServer, t0: Date, takeover: string[]) {
        const app = await dataAccess.client.app.findUnique({
            where: { id: appId },
            select: { project: { select: { organizationId: true } } },
        });
        if (!app) return undefined;
        const plan = await this.plan(app.project.organizationId, appId, { t0 });
        const database = plan.volumes.find(({ source }) => source.kind === "CONTINUOUS");
        if (plan.refusal || !plan.lost || !database) return undefined;
        const { archive, source } = database;
        if (!archive) return archiveUnreadWords();
        if (archiveLagged(t0, archive))
            return this.recordLagged(plan, appId, server, t0, source.at, archiveLaggedWords(server.name, t0, archive));
        // Only a member of the takeover set, which confirmed the loss, takes the database.
        const candidates = plan.targets.filter(({ id }) => takeover.includes(id));
        const target = bestTarget(candidates);
        if (!target) return noTargetWords(server.name, plan.neededBytes, candidates);
        await this.begin(plan, target.id, "AUTOMATIC", null);
        return undefined;
    }

    private async recordLagged(
        plan: Plan,
        appId: string,
        server: LostServer,
        t0: Date,
        dataUpTo: Date | null,
        error: string,
    ) {
        await dataAccess.client.serverLossRecovery.create({
            data: {
                organizationId: plan.organizationId,
                computeId: plan.computeId,
                appId,
                appIds: plan.apps.map(({ id }) => id),
                lostServerId: server.id,
                lostServerName: server.name,
                targetServerId: server.id,
                kind: "AUTOMATIC",
                phase: "FAILED",
                error,
                lostAt: t0,
                dataUpTo,
                finishedAt: new Date(),
            },
        });
        await dataAccess.client.appEvent.create({
            data: { appId, serverId: server.id, reason: "RESTORE_ELSEWHERE_FAILED", message: error, at: new Date() },
        });
        liveChanges.publish({ topic: "app", id: appId });
        console.warn(`[Server loss] A database on ${server.name} is not relocated: its archive lagged.`);
        return error;
    }

    private async plan(organizationId: string, appId: string, options: { t0?: Date } = {}): Promise<Plan> {
        const app = await dataAccess.client.app.findFirst({
            where: { id: appId, project: { organizationId } },
            select: {
                environmentId: true,
                environment: { select: { computeId: true } },
                appVolumes: { select: { id: true, sharedVolumeId: true }, orderBy: { createdAt: "asc" }, take: 1 },
            },
        });
        if (!app) throw new ServiceException("App not found.");
        const computeId = app.environment.computeId;
        const empty = {
            organizationId,
            computeId,
            environmentId: app.environmentId,
            lost: null,
            apps: [],
            volumes: [],
            targets: [],
            neededBytes: 0,
        };
        const [first] = app.appVolumes;
        if (!first)
            return { ...empty, refusal: "This App keeps no data on a Server, so it starts elsewhere by itself." };
        const { group, groupVolumes } = await volumeMoveService.groupOf(
            organizationId,
            first.sharedVolumeId ?? first.id,
        );
        const sourceServerId = groupVolumes.find(({ serverId }) => serverId)?.serverId ?? null;
        const lost = sourceServerId ? await this.lostServer(sourceServerId, options.t0) : null;
        const apps = await dataAccess.client.app.findMany({
            where: { id: { in: group.appIds } },
            select: { id: true, name: true, appType: true },
            orderBy: { name: "asc" },
        });
        const volumes = await this.sources(apps, groupVolumes);
        if (lost) await Promise.all(volumes.map((volume) => this.makeRoom(organizationId, volume)));
        const servers = await volumeMoveService.serversOf(computeId);
        const neededBytes = volumes.reduce((sum, { restoredSize }) => sum + imageBytes(restoredSize), 0);
        const appTypes = apps.map(({ appType }) => appType);
        const targets = servers
            .filter(({ id }) => id !== sourceServerId)
            .map((server) => ({
                id: server.id,
                name: server.name,
                roomBytes: server.roomBytes,
                refusal: targetRefusal(server, sourceServerId ?? "", { imageBytes: neededBytes, appTypes }) ?? null,
            }));
        return {
            ...empty,
            lost,
            refusal: await this.refusalOf(lost, group.appIds, groupVolumes),
            apps: apps.map(({ id, name }) => ({ id, name })),
            volumes,
            targets,
            neededBytes,
        };
    }

    /** T0 is its last renewal. */
    private async lostServer(serverId: string, t0?: Date) {
        const server = await dataAccess.client.computeNode.findUnique({
            where: { id: serverId },
            select: {
                id: true,
                name: true,
                lostAt: true,
                lossConfirmedAt: true,
                lease: { select: { renewedAt: true } },
            },
        });
        if (!server?.lostAt) return null;
        return {
            id: server.id,
            name: server.name,
            t0: t0 ?? server.lease?.renewedAt ?? server.lostAt,
            confirmed: !!server.lossConfirmedAt,
        };
    }

    private async refusalOf(
        lost: Plan["lost"],
        appIds: string[],
        volumes: { state: string; movingSince: Date | null }[],
    ): Promise<string | null> {
        const open = await dataAccess.client.serverLossRecovery.count({
            where: { appIds: { hasSome: appIds }, phase: { in: OPEN_PHASES } },
        });
        if (open > 0) return "This App is being restored on another Server.";
        if (!lost) return "This App's Server is connected. Restore on another Server is offered once a Server is lost.";
        if (!lost.confirmed)
            return `${lost.name} stopped responding, but Fastploy has not confirmed it is gone yet. Restore on another Server is offered once no other Server reaches it and nothing answers at its public address, usually within a few minutes.`;
        if (volumes.some(({ movingSince }) => movingSince)) return "This App's Volumes are moving.";
        return null;
    }

    private async sources(
        apps: { id: string; name: string; appType: string }[],
        volumes: Awaited<ReturnType<typeof volumeMoveService.groupOf>>["groupVolumes"],
    ): Promise<PlannedVolume[]> {
        const names = new Map(apps.map(({ id, name }) => [id, name]));
        const databases = new Set(apps.filter(({ appType }) => appType !== "APP").map(({ id }) => id));
        const logicalFor = new Set<string>();
        const planned: PlannedVolume[] = [];
        for (const volume of [...volumes].sort((a, b) => a.id.localeCompare(b.id))) {
            const postgres = volume.containerMountPath === POSTGRES_VOLUME_PATH;
            // A database's logical Backup restores into its first Volume, the one its data is in.
            const logical = databases.has(volume.appId) && !logicalFor.has(volume.appId);
            if (logical) logicalFor.add(volume.appId);
            const continuous = postgres ? await this.continuous(volume.appId) : undefined;
            const source = chooseSource({
                continuous,
                volume: await this.newestVolumeBackup(volume.id),
                logical: logical ? await this.newestLogicalBackup(volume.appId) : undefined,
            });
            planned.push({
                id: volume.id,
                appId: volume.appId,
                appName: names.get(volume.appId) ?? "",
                containerMountPath: volume.containerMountPath,
                handle: volume.handle,
                size: volume.size,
                imageSize: volume.imageSize,
                restoredSize: megabytesOf(volume),
                source,
                archive: continuous?.archive,
            });
        }
        return planned;
    }

    /**
     * Its image on the new Server gets the room its restore needs, so a Volume that was nearly full comes back too. An
     * archive that cannot be listed leaves that unknown, so a database relocating by itself waits for it.
     */
    private async makeRoom(organizationId: string, volume: PlannedVolume) {
        const { kind, artifactId } = volume.source;
        if (!artifactId || kind === "EMPTY") return;
        try {
            if (kind === "DATABASE_BACKUP") {
                const data = await volumeService.dataVolumeOf(volume.appId);
                const allocatedBytes = data?.allocatedBytes ?? null;
                volume.restoredSize = await restoreRoomService.ofEmptyDatabase(artifactId, {
                    ...volume,
                    allocatedBytes,
                });
                return;
            }
            const source = { artifactId, recoveryMode: kind === "CONTINUOUS" ? ("LATEST" as const) : undefined };
            volume.restoredSize = (await restoreRoomService.ofBackup(organizationId, source, volume)).imageSize;
        } catch (error) {
            console.warn("[Server loss] The room a Volume's restore needs is unknown.", { volumeId: volume.id, error });
            volume.archive = undefined;
        }
    }

    /**
     * Its time is until when the Backup and its usable WAL hold every commit: WAL holds what was written before its last
     * commit, and what its stream confirmed. A Backup itself confirms only what was written before it started.
     */
    private async continuous(appId: string): Promise<(Candidate & { archive?: ArchiveEvidence }) | undefined> {
        const policy = await dataAccess.client.backupPolicy.findFirst({
            where: { appId, kind: "POSTGRES_PHYSICAL", enabled: true, deletedAt: null },
            select: {
                id: true,
                organizationId: true,
                storageConnectionId: true,
                walGeneration: true,
                encryptedRecoveryKey: true,
            },
        });
        if (!policy) return undefined;
        const tip = await dataAccess.client.backupArtifact.findFirst({
            where: {
                kind: { in: PHYSICAL_KINDS },
                walGeneration: policy.walGeneration,
                completedAt: { not: null },
                deletedAt: null,
                run: { policyId: policy.id, status: "COMPLETED" },
            },
            orderBy: { completedAt: "desc" },
            select: {
                id: true,
                completedAt: true,
                timelineId: true,
                walEnd: true,
                run: { select: { startedAt: true } },
            },
        });
        if (!tip?.completedAt) return undefined;
        const { id: artifactId, completedAt, timelineId, walEnd, run } = tip;
        try {
            const recoveryKey = CryptoUtils.decrypt(policy.encryptedRecoveryKey);
            const end =
                timelineId && walEnd
                    ? await backupStorageService.archiveEnd(policy, recoveryKey, policy.walGeneration, {
                          timelineId,
                          walEnd,
                      })
                    : ({} as Awaited<ReturnType<typeof backupStorageService.archiveEnd>>);
            const { at: lastCommitAt = null, confirmedAt } = end;
            return {
                artifactId,
                at: newestTime([completedAt, lastCommitAt, confirmedAt]) ?? completedAt,
                archive: { lastCommitAt, confirmedAt: newestTime([confirmedAt, run.startedAt]) },
            };
        } catch (error) {
            console.warn("[Server loss] A database's archive could not be read.", { appId, error });
            return { artifactId, at: completedAt };
        }
    }

    private async newestVolumeBackup(volumeId: string): Promise<Candidate | undefined> {
        return this.newest({ kind: "VOLUME", run: { status: "COMPLETED", policy: { volumeId, kind: "VOLUME" } } });
    }

    private async newestLogicalBackup(appId: string): Promise<Candidate | undefined> {
        return this.newest({
            kind: "DATABASE_LOGICAL",
            run: { status: "COMPLETED", policy: { appId, kind: "DATABASE_LOGICAL" } },
        });
    }

    private async newest(where: Prisma.BackupArtifactWhereInput): Promise<Candidate | undefined> {
        const artifact = await dataAccess.client.backupArtifact.findFirst({
            where: { ...where, objectKey: { not: null }, completedAt: { not: null }, deletedAt: null },
            orderBy: { completedAt: "desc" },
            select: { id: true, completedAt: true, run: { select: { startedAt: true } } },
        });
        const at = artifact?.run.startedAt ?? artifact?.completedAt;
        return artifact && at ? { artifactId: artifact.id, at } : undefined;
    }

    /** The lost Server's peers answer "moved" for each old copy from now on. */
    private async begin(
        plan: Plan,
        targetServerId: string,
        kind: "AUTOMATIC" | "RESTORE",
        requestedById: string | null,
    ) {
        const lost = plan.lost;
        if (!lost) throw new ServiceException("This App's Server was not lost.");
        const appIds = plan.apps.map(({ id }) => id).sort();
        const continuous = plan.volumes.find(({ source }) => source.kind === "CONTINUOUS");
        if (continuous?.source.artifactId)
            await postgresPhysicalRestoreService.plan(
                plan.organizationId,
                continuous.source.artifactId,
                continuous.appId,
                {
                    mode: "LATEST",
                },
            );
        const logical = plan.volumes.find(({ source }) => source.kind === "DATABASE_BACKUP");
        const recovery = await appDeploymentService.inTransactionHolding(appIds, async (tx) => {
            await this.assertStillLost(tx, lost);
            const open = await tx.serverLossRecovery.count({
                where: { appIds: { hasSome: appIds }, phase: { in: OPEN_PHASES } },
            });
            if (open > 0) throw new ServiceException("This App is being restored on another Server.");
            const unchanged = await tx.appVolume.count({
                where: { id: { in: plan.volumes.map(({ id }) => id) }, serverId: lost.id },
            });
            if (unchanged !== plan.volumes.length) throw new ServiceException("The Volumes changed. Try again.");
            await tx.appDeployment.updateMany({
                where: { appId: { in: appIds }, status: { in: ["PENDING", "BUILDING"] } },
                data: { status: "SUPERSEDED" },
            });
            const created = await tx.serverLossRecovery.create({
                data: {
                    organizationId: plan.organizationId,
                    computeId: plan.computeId,
                    appId: plan.apps[0]?.id ?? appIds[0] ?? "",
                    appIds,
                    lostServerId: lost.id,
                    lostServerName: lost.name,
                    targetServerId,
                    kind,
                    lostAt: lost.t0,
                    dataUpTo: oldestDataTime(plan.volumes.map(({ source }) => source.at)),
                    databaseArtifactId: logical?.source.artifactId ?? null,
                    requestedById,
                },
            });
            for (const volume of plan.volumes) await this.startRestore(tx, plan, created.id, targetServerId, volume);
            return created;
        });
        await this.recordEvents(
            appIds,
            lost.id,
            "RESTORE_ELSEWHERE",
            kind === "AUTOMATIC"
                ? `${lost.name} was lost and every other Server confirmed it, so its database is restored on another Server to the newest data its Backups can restore.`
                : `Restore on another Server started: the Volumes on ${lost.name} are restored from their Backups, and the copies there are kept apart.`,
        );
        await netConfigService.publish(plan.computeId);
        signalNodeWork(targetServerId);
        this.changed(appIds, plan.computeId);
        return recovery;
    }

    /**
     * The Server renews nothing until the restore is committed, so its next renewal already finds its copies kept
     * apart. One that renewed or connected since the decision runs its own data.
     */
    private async assertStillLost(tx: Transaction, lost: NonNullable<Plan["lost"]>) {
        const renewedAt = await serverLeaseService.holdRenewals(tx, lost.id);
        const away = await tx.computeNode.count({
            where: { id: lost.id, lostAt: { not: null }, agentSessions: { none: { closedAt: null } } },
        });
        if (away === 1 && (!renewedAt || renewedAt.getTime() === lost.t0.getTime())) return;
        throw new ServiceException(`${lost.name} is connected again, and its Apps run there. Nothing was restored.`);
    }

    private async startRestore(
        tx: Transaction,
        plan: Plan,
        recoveryId: string,
        targetServerId: string,
        volume: PlannedVolume,
    ) {
        const fromBackup = volume.source.kind === "VOLUME_BACKUP" || volume.source.kind === "CONTINUOUS";
        await tx.restoreRun.create({
            data: {
                activeTargetKey: `volume:${volume.id}`,
                organizationId: plan.organizationId,
                computeId: plan.computeId,
                artifactId: fromBackup ? volume.source.artifactId : null,
                recoveryMode: volume.source.kind === "CONTINUOUS" ? "LATEST" : "RECOVERY_POINT",
                targetEnvironmentId: plan.environmentId,
                targetAppId: volume.appId,
                targetVolumeId: volume.id,
                status: "RUNNING",
                startedAt: new Date(),
                replacementHandle: randomUUID(),
                imageSize: volume.restoredSize,
                volumePhase: "CREATING",
                targetServerId,
                recoveryId,
            },
        });
        const epoch = await withdrawVolume(tx, volume.handle);
        await tx.returnedVolume.upsert({
            where: { handle: volume.handle },
            create: {
                handle: volume.handle,
                serverId: plan.lost?.id ?? "",
                recoveryId,
                epoch,
                appId: volume.appId,
                appName: volume.appName,
                volumeId: volume.id,
                mountPath: volume.containerMountPath,
                sizeBytes: BigInt(imageBytes(Math.max(volume.size, volume.imageSize ?? 0))),
            },
            update: { recoveryId, epoch },
        });
    }

    async reconcileOpen() {
        const open = await dataAccess.client.serverLossRecovery.findMany({
            where: { phase: { in: OPEN_PHASES } },
            select: { id: true },
        });
        await mapConcurrent(open, CONCURRENCY, ({ id }) =>
            this.reconcile(id).catch((error: unknown) =>
                console.error("[Server loss] Reconciling a recovery failed; it retries.", { recoveryId: id, error }),
            ),
        );
        await this.giveBackEnded();
        const expired = await dataAccess.client.returnedVolume.findMany({
            where: { expiresAt: { lte: new Date() } },
            select: { serverId: true },
            distinct: ["serverId"],
        });
        for (const { serverId } of expired) signalNodeWork(serverId);
    }

    reconcile(recoveryId: string): Promise<void> {
        return this.turns.run(recoveryId, () => this.reconcileNow(recoveryId));
    }

    private async reconcileNow(recoveryId: string) {
        const recovery = await dataAccess.client.serverLossRecovery.findUnique({
            where: { id: recoveryId },
            include: { restores: { select: { id: true, status: true, volumePhase: true, errorMessage: true } } },
        });
        if (!recovery) return;
        if (recovery.phase === "RESTORING") return this.reconcileRestoring(recovery);
        if (recovery.phase === "DEPLOYING") return this.reconcileDeploying(recovery);
        if (recovery.phase === "DATABASE") return this.reconcileDatabase(recovery);
    }

    /** A target lost before the swap ends it at once, so a database relocating by itself is tried elsewhere. */
    private async reconcileRestoring(recovery: {
        id: string;
        targetServerId: string;
        restores: { status: string; volumePhase: string | null; errorMessage: string | null }[];
    }) {
        const failed = recovery.restores.find(({ status }) => status === "FAILED" || status === "CANCELLED");
        if (failed) return this.fail(recovery.id, failed.errorMessage ?? "A Volume's restore failed.");
        const target = await dataAccess.client.computeNode.findUnique({
            where: { id: recovery.targetServerId },
            select: { name: true, lostAt: true },
        });
        if (!target || target.lostAt)
            return this.fail(
                recovery.id,
                `${target?.name ?? "The Server"}, where it was being restored, stopped responding. Nothing was changed.`,
            );
        if (recovery.restores.every(({ volumePhase }) => volumePhase === "RESTORED")) await this.swap(recovery.id);
    }

    /** The old copies stay apart on the lost Server. */
    private async swap(recoveryId: string) {
        const now = new Date();
        const swapped = await dataAccess.client.$transaction(async (tx) => {
            const recovery = await tx.serverLossRecovery.findUniqueOrThrow({
                where: { id: recoveryId },
                include: {
                    restores: {
                        select: {
                            id: true,
                            replacementHandle: true,
                            imageSize: true,
                            recoveredAt: true,
                            completeUntil: true,
                            targetVolume: {
                                select: {
                                    id: true,
                                    appId: true,
                                    containerMountPath: true,
                                    size: true,
                                    imageSize: true,
                                },
                            },
                        },
                    },
                },
            });
            const claimed = await tx.serverLossRecovery.updateMany({
                where: { id: recoveryId, phase: "RESTORING" },
                data: { phase: "DEPLOYING" },
            });
            if (claimed.count !== 1) return undefined;
            const restored = {
                lastCommitAt: newestTime(recovery.restores.map(({ recoveredAt }) => recoveredAt)),
                completeUntil: newestTime(recovery.restores.map(({ completeUntil }) => completeUntil)),
            };
            for (const restore of recovery.restores) {
                const volume = restore.targetVolume;
                if (!volume || !restore.replacementHandle) continue;
                const ended = await tx.restoreRun.updateMany({
                    where: { id: restore.id, status: "RUNNING", volumePhase: "RESTORED" },
                    data: { status: "COMPLETED", volumePhase: "SWAPPED", activeTargetKey: null, finishedAt: now },
                });
                if (ended.count !== 1) throw new Error(`Restore ${restore.id} is no longer written.`);
                await tx.appVolume.update({
                    where: { id: volume.id },
                    data: {
                        handle: restore.replacementHandle,
                        serverId: recovery.targetServerId,
                        state: "READY",
                        stateError: null,
                        imageSize: restoredMegabytes(restore, volume),
                    },
                });
                await startWalGeneration(tx, volume.appId, now);
            }
            for (const appId of recovery.appIds) await this.moveOwnership(tx, appId, recovery, now);
            await tx.serverLossRecovery.update({ where: { id: recoveryId }, data: restored });
            return { ...recovery, ...restored };
        });
        if (!swapped) return;
        for (const restore of swapped.restores) restoreRunChanged(restore.id);
        const target = await dataAccess.client.computeNode.findUnique({
            where: { id: swapped.targetServerId },
            select: { name: true },
        });
        const data = swapped.lastCommitAt || swapped.completeUntil ? ` ${restoredDataWords(swapped)}` : "";
        const enlarged = swapped.restores.flatMap(({ targetVolume, ...restore }) => {
            if (!targetVolume) return [];
            const restoredSize = restoredMegabytes(restore, targetVolume);
            return restoredSize > megabytesOf(targetVolume) ? [` ${enlargedOf(targetVolume, restoredSize)}`] : [];
        });
        await this.recordEvents(
            swapped.appIds,
            swapped.targetServerId,
            "RESTORED_ELSEWHERE",
            `Restored on ${target?.name ?? "another Server"}; it starts there.${data}${enlarged.join("")} The copy on ${swapped.lostServerName} is kept apart, never started again.`,
        );
        await workloadDesiredService.publish([swapped.lostServerId, swapped.targetServerId]);
        await netConfigService.publish(swapped.computeId);
        signalNodeWork(swapped.lostServerId);
        this.changed(swapped.appIds, swapped.computeId);
        await redeployAsLastRan(swapped.appIds, "ServerLoss");
    }

    private async moveOwnership(
        tx: Transaction,
        appId: string,
        recovery: { lostServerId: string; targetServerId: string },
        since: Date,
    ) {
        const workload = postgresWorkload(appId);
        const row = await tx.workloadOwnership.findUnique({ where: { workload }, select: { serverId: true } });
        if (!row) return;
        await assignOwnership(tx, workload, recovery.targetServerId, recovery.lostServerId, since);
    }

    private async reconcileDeploying(recovery: ServerLossRecovery) {
        const deploying = await dataAccess.client.appDeployment.count({
            where: {
                appId: { in: recovery.appIds },
                status: { in: ["PENDING", "BUILDING", "DEPLOYING"] },
            },
        });
        const waited = Date.now() - recovery.updatedAt.getTime() > DEPLOY_WAIT_MS;
        if (deploying > 0 && !waited) return;
        if (!recovery.databaseArtifactId) {
            await this.finish(recovery.id, "COMPLETED", null);
            return;
        }
        const database = await dataAccess.client.backupArtifact.findUnique({
            where: { id: recovery.databaseArtifactId },
            select: { run: { select: { policy: { select: { appId: true } } } } },
        });
        const appId = database?.run.policy.appId ?? recovery.appId;
        try {
            const restore = await databaseRestoreService.start(
                recovery.organizationId,
                recovery.databaseArtifactId,
                appId,
            );
            await dataAccess.client.serverLossRecovery.updateMany({
                where: { id: recovery.id, phase: "DEPLOYING" },
                data: { phase: "DATABASE", databaseRestoreId: restore.id },
            });
            this.changed(recovery.appIds);
        } catch (error) {
            const reason = error instanceof ServiceException ? error.message : "it could not start";
            await this.finish(
                recovery.id,
                "FAILED",
                `The database starts empty on its new Server, and its Backup was not restored into it: ${reason} Restore it from the Backups page.`,
            );
        }
    }

    private async reconcileDatabase(recovery: ServerLossRecovery) {
        const restore = recovery.databaseRestoreId
            ? await dataAccess.client.restoreRun.findUnique({
                  where: { id: recovery.databaseRestoreId },
                  select: { status: true, errorMessage: true },
              })
            : null;
        if (restore?.status === "COMPLETED") return this.finish(recovery.id, "COMPLETED", null);
        if (restore && !["FAILED", "CANCELLED"].includes(restore.status)) return;
        await this.finish(
            recovery.id,
            "FAILED",
            `The database runs on its new Server, but its Backup did not restore into it: ${restore?.errorMessage ?? "the restore is gone"} Restore it from the Backups page.`,
        );
    }

    private async finish(recoveryId: string, phase: "COMPLETED" | "FAILED", error: string | null) {
        const recovery = await dataAccess.client.serverLossRecovery.update({
            where: { id: recoveryId },
            data: { phase, error, finishedAt: new Date() },
            select: { appIds: true, targetServerId: true },
        });
        if (error) await this.recordEvents(recovery.appIds, recovery.targetServerId, "RESTORE_ELSEWHERE_FAILED", error);
        this.changed(recovery.appIds);
    }

    /** Nothing about the Volumes changed, so their copies on the lost Server are given back. */
    private async fail(recoveryId: string, reason: string) {
        const claimed = await dataAccess.client.serverLossRecovery.updateMany({
            where: { id: recoveryId, phase: "RESTORING" },
            data: { phase: "FAILED", error: reason, finishedAt: new Date() },
        });
        if (claimed.count !== 1) return;
        const recovery = await this.giveBack(recoveryId);
        const away = await dataAccess.client.computeNode.count({
            where: { id: recovery.lostServerId, lostAt: { not: null } },
        });
        const home = recovery.lostServerName;
        await this.recordEvents(
            recovery.appIds,
            recovery.targetServerId,
            "RESTORE_ELSEWHERE_FAILED",
            `Restore on another Server failed: ${reason} Its data is still on ${home}, and it runs there again${away ? ` once ${home} is back` : ""}.`,
        );
    }

    /** Finishes what a control plane that stopped between a failure and its giveBack left. */
    private async giveBackEnded() {
        const ended = await dataAccess.client.returnedVolume.findMany({
            where: TO_GIVE_BACK,
            select: { recoveryId: true },
            distinct: ["recoveryId"],
        });
        await mapConcurrent(
            ended.flatMap(({ recoveryId }) => recoveryId ?? []),
            CONCURRENCY,
            (recoveryId) =>
                this.turns
                    .run(recoveryId, () => this.giveBack(recoveryId))
                    .catch((error: unknown) =>
                        console.error("[Server loss] Giving copies back failed; it retries.", { recoveryId, error }),
                    ),
        );
    }

    /**
     * A copy that is still its Volume's image runs on its Server again: the peers stop answering that it moved, and the
     * Server's document gives it the Volume at a higher epoch, which alone lifts its Agent's fence. A later restore
     * that took the copies over keeps them: both hold the lost Server's renewals.
     */
    private async giveBack(recoveryId: string) {
        const recovery = await dataAccess.client.serverLossRecovery.findUniqueOrThrow({
            where: { id: recoveryId },
            select: {
                appIds: true,
                computeId: true,
                lostServerId: true,
                lostServerName: true,
                targetServerId: true,
                restores: { where: { status: "RUNNING" }, select: { id: true } },
            },
        });
        for (const restore of recovery.restores)
            await volumeRestoreService.abandon(restore.id, "Another Volume of the restore on another Server failed.");
        const { lostServerId } = recovery;
        await dataAccess.client.$transaction(async (tx) => {
            await serverLeaseService.holdRenewals(tx, lostServerId);
            const copies = await tx.returnedVolume.findMany({
                where: { ...TO_GIVE_BACK, recoveryId },
                select: { handle: true },
            });
            const live = await tx.appVolume.findMany({
                where: { handle: { in: copies.map(({ handle }) => handle) }, serverId: lostServerId },
                select: { handle: true },
            });
            for (const { handle } of live) {
                await assignOwnership(tx, volumeWorkload(handle), lostServerId, null, new Date());
                await tx.returnedVolume.delete({ where: { handle } });
            }
        });
        await workloadDesiredService.publish([lostServerId]);
        await netConfigService.publish(recovery.computeId);
        this.changed(recovery.appIds, recovery.computeId);
        return recovery;
    }

    async workFor(serverId: string): Promise<ReturnWork[]> {
        const server = await dataAccess.client.computeNode.findUnique({
            where: { id: serverId },
            select: { lostAt: true },
        });
        if (!server || server.lostAt) return [];
        const rows = await dataAccess.client.returnedVolume.findMany({
            where: {
                serverId,
                OR: [TO_RETURN, { expiresAt: { lte: new Date() } }],
            },
            select: { handle: true, returnedAt: true },
            orderBy: { handle: "asc" },
        });
        return rows.map(({ handle, returnedAt }) =>
            returnedAt
                ? { kind: "volume.delete", source: `delete:${handle}`, payload: { volume: handle } }
                : { kind: "volume.return", source: `return:${handle}`, payload: { volume: handle } },
        );
    }

    /** One the Server no longer held is forgotten. */
    async recordReturn(
        serverId: string,
        handle: string,
        outcome: { state: string; error: string | null; data?: unknown },
    ) {
        if (outcome.state !== "SUCCEEDED") {
            console.warn(`[Server loss] Returning copy ${handle} on Server ${serverId} failed: ${outcome.error}`);
            return;
        }
        const result = volumeReturnResultZodModel.safeParse(outcome.data);
        if (!result.success) return;
        const row = await dataAccess.client.returnedVolume.findFirst({
            where: { handle, serverId },
            select: { appId: true, server: { select: { computeId: true } } },
        });
        if (!row) return;
        if (!result.data.found) {
            await dataAccess.client.returnedVolume.deleteMany({ where: { handle, serverId } });
        } else {
            const returnedAt = new Date();
            await dataAccess.client.returnedVolume.updateMany({
                where: { handle, serverId, returnedAt: null },
                data: {
                    returnedAt,
                    sha256: result.data.sha256,
                    sizeBytes: BigInt(result.data.sizeBytes),
                    expiresAt: new Date(returnedAt.getTime() + RETURNED_KEPT_MS),
                },
            });
        }
        await netConfigService.publish(row.server.computeId);
        if (row.appId) liveChanges.publish({ topic: "app", id: row.appId });
    }

    async recordDeleted(serverId: string, handle: string) {
        await dataAccess.client.returnedVolume.deleteMany({ where: { handle, serverId, returnedAt: { not: null } } });
    }

    async returnedOf(appId: string) {
        const rows = await dataAccess.client.returnedVolume.findMany({
            where: { appId },
            orderBy: { createdAt: "desc" },
            select: {
                handle: true,
                mountPath: true,
                sizeBytes: true,
                createdAt: true,
                returnedAt: true,
                sha256: true,
                expiresAt: true,
                server: { select: { name: true } },
            },
        });
        return rows.map(({ server, sizeBytes, ...row }) => ({
            ...row,
            serverName: server.name,
            sizeBytes: Number(sizeBytes),
        }));
    }

    /**
     * A Compute held after a restore of the control plane waits, and so does a database on a lost Server. Each Compute
     * is on its own, so one that fails holds up no other organization's.
     */
    async reconcileOwnership() {
        const [databases, rows] = await Promise.all([
            dataAccess.client.appVolume.findMany({
                where: {
                    containerMountPath: POSTGRES_VOLUME_PATH,
                    sharedVolumeId: null,
                    serverId: { not: null },
                    app: {
                        appType: "POSTGRES",
                        deletionStatus: null,
                        backupPolicies: { some: { kind: "POSTGRES_PHYSICAL", enabled: true, deletedAt: null } },
                        environment: { compute: { restoreHeldSince: null } },
                    },
                },
                select: {
                    appId: true,
                    serverId: true,
                    server: { select: { lostAt: true } },
                    app: { select: { environment: { select: { computeId: true } } } },
                },
            }),
            dataAccess.client.workloadOwnership.findMany({
                where: { workload: { startsWith: postgresWorkload("") } },
                select: {
                    workload: true,
                    serverId: true,
                    server: { select: { computeId: true, compute: { select: { restoreHeldSince: true } } } },
                },
            }),
        ]);
        const wanted = new Map(databases.map((row) => [postgresWorkload(row.appId), row]));
        const owned = new Map(rows.map((row) => [row.workload, row]));
        const computes = new Map<string, OwnershipChanges>();
        const changesOf = (computeId: string) => {
            const changes = computes.get(computeId) ?? { assigned: [], dropped: [] };
            computes.set(computeId, changes);
            return changes;
        };
        for (const [workload, { serverId, server, app }] of wanted) {
            const from = owned.get(workload)?.serverId ?? null;
            if (!serverId || server?.lostAt || from === serverId) continue;
            changesOf(app.environment.computeId).assigned.push({ workload, serverId, from });
        }
        for (const [workload, { serverId, server }] of owned) {
            if (wanted.has(workload) || server.compute.restoreHeldSince) continue;
            changesOf(server.computeId).dropped.push({ workload, serverId });
        }
        await mapConcurrent([...computes], CONCURRENCY, ([computeId, changes]) =>
            this.changeOwnership(changes).catch((error: unknown) =>
                console.error("[Server loss] A Compute's database owners were not settled; it retries.", {
                    computeId,
                    error,
                }),
            ),
        );
        const forgotten = await this.forgetGivenBack();
        if (forgotten.length > 0) await workloadDesiredService.publish([...new Set(forgotten)]);
    }

    private async changeOwnership({ assigned, dropped }: OwnershipChanges) {
        await dataAccess.client.$transaction(async (tx) => {
            for (const { workload, serverId, from } of assigned)
                await assignOwnership(tx, workload, serverId, from, new Date());
            for (const { workload, serverId } of dropped)
                await tx.workloadOwnership.deleteMany({ where: { workload, serverId } });
        });
        const touched = [
            ...assigned.flatMap(({ serverId, from }) => [serverId, from]),
            ...dropped.map((d) => d.serverId),
        ];
        await workloadDesiredService.publish([...new Set(touched.filter((id) => id !== null))]);
    }

    /** A Volume given back stays its Server's until it has another image, moves or is deleted. */
    private async forgetGivenBack(): Promise<string[]> {
        const prefix = volumeWorkload("");
        const rows = await dataAccess.client.workloadOwnership.findMany({
            where: { workload: { startsWith: prefix }, server: { compute: { restoreHeldSince: null } } },
            select: { workload: true, serverId: true },
        });
        if (rows.length === 0) return [];
        const volumes = await dataAccess.client.appVolume.findMany({
            where: { handle: { in: rows.map(({ workload }) => workload.slice(prefix.length)) } },
            select: { handle: true, serverId: true },
        });
        const homes = new Map(volumes.map(({ handle, serverId }) => [volumeWorkload(handle), serverId]));
        const gone = rows.filter(({ workload, serverId }) => homes.get(workload) !== serverId);
        await dataAccess.client.workloadOwnership.deleteMany({
            where: { workload: { in: gone.map(({ workload }) => workload) } },
        });
        return gone.map(({ serverId }) => serverId);
    }

    private async recordEvents(appIds: string[], serverId: string, reason: string, message: string) {
        const at = new Date();
        await dataAccess.client.appEvent.createMany({
            data: appIds.map((appId) => ({ appId, serverId, reason, message, at })),
        });
    }

    private changed(appIds: string[], computeId?: string) {
        for (const id of appIds) liveChanges.publish({ topic: "app", id });
        if (computeId) liveChanges.publish({ topic: "compute", id: computeId });
    }
}

const volumeRelocationService = new VolumeRelocationService();
export default volumeRelocationService;
