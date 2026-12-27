import { randomBytes } from "node:crypto";
import type { Prisma, VolumeSnapshot } from "@prisma/client";
import { volumeSnapshotResultZodModel } from "@/shared/agent-protocol/v1/work";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { signalNodeWork } from "../compute/node-work-signal.utils";
import { type StorageReport, snapshotRefusal } from "./volume.utils";

type Client = Prisma.TransactionClient | typeof dataAccess.client;

type SnapshotKind = "RESTORE_POINT" | "BACKUP_SOURCE" | "PRE_RESTORE" | "PRE_UPGRADE";

export type SnapshotWork =
    | { kind: "volume.snapshot"; source: string; payload: { volume: string; snapshot: string } }
    | { kind: "volume.snapshotDelete"; source: string; payload: { snapshot: string } };

const MAX_SNAPSHOTS = 10;
const RECLAIM_BELOW = 0.1;
const SAVED_BEFORE_KEPT_MS = 7 * 24 * 3_600_000;
const SAVED_BEFORE = new Set(["PRE_RESTORE", "PRE_UPGRADE"]);
const FINAL_RUNS = new Set(["COMPLETED", "FAILED", "CANCELLED"]);
const OPEN_RESTORES = ["PREPARING", "PENDING", "RUNNING", "FINALIZING", "CANCELLING"];
/** Never one a Backup or a restore still reads, nor one an upgrade saved, which only its Undo may restore. */
const RECLAIMABLE: SnapshotKind[] = ["RESTORE_POINT", "PRE_RESTORE"];

const MADE = ["READY", "RESIZING"];
/**
 * The snapshots a Server keeps or is taking. Whatever a failed one left is deleted on its Server at once, and a
 * deletion is asked for before any snapshot taken after it.
 */
const KEPT = ["PENDING", "READY"];

const TOO_MANY = "This Volume already keeps 10 snapshots, the most it can. Delete a restore point, then try again.";

/**
 * Taken in one reflink while the filesystem is frozen, so it is consistent as of one instant. The Agent refuses one
 * below 20% free, and the control plane deletes the oldest restore point below 10%.
 */
class VolumeSnapshotService {
    /**
     * A Volume at its 10 snapshots refuses a restore point; a Backup or a restore makes room by deleting the oldest
     * restore point. The caller signals the snapshot's Server once it committed: until then that Server's work holds no
     * snapshot to take.
     */
    async take(
        client: Client,
        volumeId: string,
        kind: SnapshotKind,
        details: { label?: string; backupRunId?: string } = {},
    ): Promise<VolumeSnapshot> {
        const volume = await client.appVolume.findUnique({
            where: { id: volumeId },
            select: {
                handle: true,
                serverId: true,
                state: true,
                sharedVolumeId: true,
                databaseUpgrades: { where: { activeAppId: { not: null } }, select: { id: true } },
            },
        });
        if (!volume || volume.sharedVolumeId) throw new ServiceException("Volume not found.");
        if (!volume.serverId || !MADE.includes(volume.state))
            throw new ServiceException("This Volume has not been made on a Server yet, so there is nothing to save.");
        // It may hold the copy another version is taking over, which goes when that version does not start. A restore's
        // own snapshot needs no check: an upgrade admits no restore.
        if (["RESTORE_POINT", "BACKUP_SOURCE"].includes(kind) && volume.databaseUpgrades.length > 0)
            throw new ServiceException("This database is being upgraded. Save its Volume once the upgrade finished.");
        const kept = await client.volumeSnapshot.findMany({
            where: { volumeId, state: { in: KEPT } },
            orderBy: { createdAt: "asc" },
            select: { id: true, kind: true, state: true },
        });
        if (kept.length >= MAX_SNAPSHOTS) {
            const oldest =
                kind === "RESTORE_POINT" ? undefined : kept.find((s) => RECLAIMABLE.includes(s.kind as SnapshotKind));
            if (!oldest) throw new ServiceException(TOO_MANY);
            await client.volumeSnapshot.update({ where: { id: oldest.id }, data: { state: "DELETING" } });
        }
        return client.volumeSnapshot.create({
            data: {
                name: `${volume.handle}.s-${randomBytes(6).toString("hex")}`,
                volumeId,
                handle: volume.handle,
                serverId: volume.serverId,
                kind,
                label: details.label,
                backupRunId: details.backupRunId,
            },
        });
    }

    /** Why a Volume can't be saved before it is replaced, so that nothing is stopped for a save that can't be made. */
    async saveRefusal(volumeId: string, client: Client = dataAccess.client): Promise<string | undefined> {
        const [volume, kept] = await Promise.all([
            client.appVolume.findUnique({
                where: { id: volumeId },
                select: { server: { select: { storageReport: true } } },
            }),
            client.volumeSnapshot.findMany({
                where: { volumeId, state: { in: KEPT } },
                select: { kind: true },
            }),
        ]);
        const reclaimable = kept.some(({ kind }) => RECLAIMABLE.includes(kind as SnapshotKind));
        if (kept.length >= MAX_SNAPSHOTS && !reclaimable) return TOO_MANY;
        return snapshotRefusal((volume?.server?.storageReport ?? null) as StorageReport | null);
    }

    /** With what an upgrade saved, which takes space until its Undo is no longer possible. */
    async listForVolume(organizationId: string, volumeId: string) {
        return dataAccess.client.volumeSnapshot.findMany({
            where: {
                volumeId,
                kind: { in: [...RECLAIMABLE, "PRE_UPGRADE"] },
                state: { not: "DELETING" },
                volume: { app: { project: { organizationId } } },
            },
            orderBy: { createdAt: "desc" },
        });
    }

    async remove(organizationId: string, snapshotId: string) {
        const snapshot = await dataAccess.client.volumeSnapshot.findFirst({
            where: { id: snapshotId, kind: { in: RECLAIMABLE }, volume: { app: { project: { organizationId } } } },
            select: {
                id: true,
                serverId: true,
                clearedAt: true,
                restoresFrom: { where: { status: { in: OPEN_RESTORES } } },
            },
        });
        if (!snapshot) throw new ServiceException("Restore point not found.");
        if (snapshot.restoresFrom.length > 0)
            throw new ServiceException("A restore is reading this restore point. Try again once it ended.");
        if (snapshot.clearedAt) {
            await dataAccess.client.volumeSnapshot.delete({ where: { id: snapshot.id } });
            return;
        }
        await dataAccess.client.volumeSnapshot.update({ where: { id: snapshot.id }, data: { state: "DELETING" } });
        signalNodeWork(snapshot.serverId);
    }

    async workFor(serverId: string, now = new Date()): Promise<SnapshotWork[]> {
        const snapshots = await dataAccess.client.volumeSnapshot.findMany({
            where: { serverId },
            orderBy: { createdAt: "asc" },
            select: {
                name: true,
                handle: true,
                kind: true,
                state: true,
                volumeId: true,
                clearedAt: true,
                createdAt: true,
                backupRun: { select: { status: true } },
                restoresFrom: { where: { status: { in: OPEN_RESTORES } }, select: { id: true } },
                savedBefore: { where: { status: { in: OPEN_RESTORES } }, select: { id: true } },
                databaseUpgrades: { where: { status: "RUNNING" }, select: { id: true } },
            },
        });
        return snapshots.flatMap((snapshot): SnapshotWork[] => {
            if (snapshot.state === "PENDING")
                return [
                    {
                        kind: "volume.snapshot",
                        source: `snapshot:${snapshot.name}`,
                        payload: { volume: snapshot.handle, snapshot: snapshot.name },
                    },
                ];
            if (!this.unneeded(snapshot, now)) return [];
            return [
                {
                    kind: "volume.snapshotDelete",
                    source: `snapshot-delete:${snapshot.name}`,
                    payload: { snapshot: snapshot.name },
                },
            ];
        });
    }

    private unneeded(
        snapshot: {
            kind: string;
            state: string;
            volumeId: string | null;
            clearedAt: Date | null;
            createdAt: Date;
            backupRun: { status: string } | null;
            restoresFrom: { id: string }[];
            savedBefore: { id: string }[];
            databaseUpgrades: { id: string }[];
        },
        now: Date,
    ) {
        const readers = [...snapshot.restoresFrom, ...snapshot.savedBefore, ...snapshot.databaseUpgrades];
        if (readers.length > 0) return false;
        if (snapshot.state === "DELETING" || snapshot.volumeId === null) return true;
        // An Agent that stopped while it took one may have made it all the same.
        if (snapshot.state === "FAILED") return snapshot.clearedAt === null;
        if (snapshot.kind === "BACKUP_SOURCE") return !snapshot.backupRun || FINAL_RUNS.has(snapshot.backupRun.status);
        return SAVED_BEFORE.has(snapshot.kind) && snapshot.createdAt.getTime() < now.getTime() - SAVED_BEFORE_KEPT_MS;
    }

    async recordResult(
        serverId: string,
        work: { kind: string; payload: unknown },
        outcome: { state: string; error: string | null; data: unknown },
    ) {
        const { snapshot: name } = work.payload as { snapshot: string };
        const succeeded = outcome.state === "SUCCEEDED";
        if (work.kind === "volume.snapshotDelete") {
            if (succeeded) await this.deleted(serverId, name);
            else console.warn(`[Volumes] Deleting snapshot ${name} on Server ${serverId} failed: ${outcome.error}`);
            return null;
        }
        if (work.kind !== "volume.snapshot") return null;
        const result = volumeSnapshotResultZodModel.safeParse(outcome.data);
        const { count } = await dataAccess.client.volumeSnapshot.updateMany({
            where: { name, serverId, state: "PENDING" },
            data:
                succeeded && result.success
                    ? {
                          state: "READY",
                          error: null,
                          sizeBytes: BigInt(result.data.sizeBytes),
                          blockedMicroseconds: Math.min(result.data.blockedMicroseconds, 2_147_483_647),
                          readyAt: new Date(),
                      }
                    : { state: "FAILED", error: outcome.error || "The Server could not take the snapshot." },
        });
        if (count === 0) return null;
        if (!succeeded) console.warn(`[Volumes] Snapshot ${name} on Server ${serverId} failed: ${outcome.error}`);
        await this.forgetEarlierFailures(name);
        const snapshot = await dataAccess.client.volumeSnapshot.findUnique({
            where: { name },
            select: {
                backupRunId: true,
                savedBefore: { select: { id: true } },
                databaseUpgrades: { where: { status: "RUNNING" }, select: { id: true } },
            },
        });
        return {
            backupRunId: snapshot?.backupRunId ?? null,
            restoreIds: snapshot?.savedBefore.map(({ id }) => id) ?? [],
            upgradeIds: snapshot?.databaseUpgrades.map(({ id }) => id) ?? [],
        };
    }

    /** A failed restore point stays to show why it failed; every other snapshot's row goes with its image. */
    private async deleted(serverId: string, name: string) {
        const { count } = await dataAccess.client.volumeSnapshot.updateMany({
            where: { name, serverId, kind: "RESTORE_POINT", state: "FAILED", volumeId: { not: null } },
            data: { clearedAt: new Date() },
        });
        if (count === 0) await dataAccess.client.volumeSnapshot.deleteMany({ where: { name, serverId } });
        else await this.forgetEarlierFailures(name);
    }

    /** A Volume lists only its latest failed restore point, until a later one is saved. */
    private async forgetEarlierFailures(name: string) {
        const snapshot = await dataAccess.client.volumeSnapshot.findUnique({
            where: { name },
            select: { volumeId: true, kind: true },
        });
        if (!snapshot?.volumeId || snapshot.kind !== "RESTORE_POINT") return;
        const where = { volumeId: snapshot.volumeId, kind: "RESTORE_POINT" };
        const latest = await dataAccess.client.volumeSnapshot.findFirst({
            where: { ...where, state: { in: ["READY", "FAILED"] } },
            orderBy: { createdAt: "desc" },
            select: { createdAt: true },
        });
        if (!latest) return;
        await dataAccess.client.volumeSnapshot.deleteMany({
            where: { ...where, state: "FAILED", clearedAt: { not: null }, createdAt: { lt: latest.createdAt } },
        });
    }

    /** One per report. */
    async reclaim(serverId: string, report: StorageReport) {
        const filesystem = report.filesystem;
        if (!filesystem || filesystem.freeBytes >= filesystem.sizeBytes * RECLAIM_BELOW) return;
        const oldest = await dataAccess.client.volumeSnapshot.findFirst({
            where: {
                serverId,
                kind: { in: RECLAIMABLE },
                state: "READY",
                restoresFrom: { none: { status: { in: OPEN_RESTORES } } },
                // A restore to the latest data reads where its database stopped from the copy it saved.
                savedBefore: { none: { status: { in: OPEN_RESTORES } } },
            },
            orderBy: { createdAt: "asc" },
            select: { id: true, name: true },
        });
        if (!oldest) return;
        console.warn(`[Volumes] Server ${serverId} is low on volume space: deleting restore point ${oldest.name}.`);
        await dataAccess.client.volumeSnapshot.update({ where: { id: oldest.id }, data: { state: "DELETING" } });
        signalNodeWork(serverId);
    }
}

const volumeSnapshotService = new VolumeSnapshotService();
export default volumeSnapshotService;
