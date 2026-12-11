import type { Prisma } from "@prisma/client";
import dataAccess from "../adapters/db.client";
import backupExecutionService from "./backup-execution.service";
import volumeBackupService from "./volume-backup.service";

const OPEN = ["PENDING", "RUNNING"];

/**
 * Takes the last Backup of a deletion asked for at `requestedAt`, on each of these schedules that is on. The caller
 * comes back until it is no longer RUNNING. One running since before the request holds older data, so another follows
 * once it ended.
 */
export async function takeLastBackups(
    organizationId: string,
    schedules: Prisma.BackupPolicyWhereInput,
    requestedAt: Date,
): Promise<"DONE" | "RUNNING" | "FAILED"> {
    const due = await dataAccess.client.backupPolicy.findMany({
        where: {
            AND: [schedules],
            deletedAt: null,
            enabled: true,
            // A Volume whose image was never made holds nothing to back up.
            OR: [
                { kind: { not: "VOLUME" } },
                { volume: { serverId: { not: null }, state: { in: ["READY", "RESIZING"] } } },
            ],
        },
        select: {
            id: true,
            kind: true,
            runs: {
                where: {
                    trigger: { not: "VERIFICATION" },
                    OR: [{ createdAt: { gte: requestedAt } }, { status: { in: OPEN } }],
                },
                orderBy: { createdAt: "desc" },
                take: 1,
                select: { status: true },
            },
        },
    });
    const latest = due.map(({ runs }) => runs[0]);
    if (latest.some((run) => run?.status === "FAILED" || run?.status === "CANCELLED")) return "FAILED";
    await Promise.all(
        due
            .filter(({ runs }) => runs.length === 0)
            .map(({ id, kind }) =>
                kind === "VOLUME"
                    ? volumeBackupService.startFinal(organizationId, id)
                    : backupExecutionService.startSafety(organizationId, id),
            ),
    );
    return latest.every((run) => run?.status === "COMPLETED") ? "DONE" : "RUNNING";
}
