import type { OutputOf } from "@/shared/api/client";
import { v1Contracts } from "@/shared/contracts/v1";
import { dateFormat } from "@/shared/format/date";
import type { BackupApiModel, RestoreApiModel } from "@/shared/model/backup-api.model";
import { restoredData } from "@/shared/utils/restored-data.utils";
import { api } from "../api";
import { type Command, confirm, flag, type Input, text } from "../command";
import type { CliContext } from "../context";
import { CliError } from "../errors";
import { ENVIRONMENT_OPTION, linkedService } from "../workspace";

const { formatDateTime } = dateFormat("UTC");

type StorageConnection = OutputOf<typeof v1Contracts.listStorageConnections>[number];

/** So a small Backup does not show as 0 GB. */
function size(bytes: number) {
    const power = Math.min(Math.max(Math.floor(Math.log(Math.max(bytes, 1)) / Math.log(1024)), 1), 3);
    return `${Math.round((bytes / 1024 ** power) * 10) / 10} ${["KB", "MB", "GB"][power - 1]}`;
}

function describe({ kind, usage }: StorageConnection) {
    if (kind === "own") return "";
    const used = usage ? `, ${size(usage.usedBytes)} of ${size(usage.allowanceBytes)} used` : "";
    return ` (Fastploy's own storage for database backups${used})`;
}

/** On Fastploy Backups only continuous backups count toward the use. */
function computeLines({ kind, computes }: StorageConnection) {
    return computes.map(({ name, imagesBytes, continuousBackupsBytes }) => {
        const counted = kind === "fastploy" ? " (counted)" : "";
        const parts = [
            [imagesBytes, "of images"],
            [continuousBackupsBytes, `of continuous backups${counted}`],
        ] as const;
        const held = parts.filter(([bytes]) => bytes > 0).map(([bytes, what]) => `${size(bytes)} ${what}`);
        return `    ${name}: ${held.length ? held.join(", ") : "empty"}`;
    });
}

export const backupsStorage: Command = {
    name: "backups storage",
    changes: false,
    summary:
        "Where backups can go: Fastploy Backups and your own buckets, by the name backup.storage takes, and what each Compute keeps there",
    async run(context) {
        const storages = await api(context).call(v1Contracts.listStorageConnections);
        const lines = (storage: StorageConnection) => [
            `  ${storage.name}${describe(storage)}${storage.default ? ", the default" : ""}`,
            ...computeLines(storage),
        ];
        return {
            data: { storages },
            text: storages.length
                ? ["Backups can go to:", ...storages.flatMap(lines)].join("\n")
                : "No storage for backups yet. Add a Storage Connection in the dashboard.",
        };
    },
};

const FINISHED = new Set(["COMPLETED", "FAILED", "CANCELLED"]);
const POLL_MS = 3_000;

const WAIT_OPTIONS = {
    options: { "no-wait": { type: "boolean" }, timeout: { type: "string" } },
    help: { timeout: "Minutes to wait (60)" },
} satisfies Pick<Command, "options" | "help">;

function timeoutMinutes(input: Input) {
    const minutes = Number(text(input, "timeout") ?? 60);
    if (!(minutes > 0)) throw new CliError("--timeout takes a number of minutes.");
    return minutes;
}

async function waitUntilFinished<T extends { status: string }>(
    context: CliContext,
    minutes: number,
    read: () => Promise<T>,
    late: string,
): Promise<T> {
    const deadline = context.now() + minutes * 60_000;
    for (;;) {
        const item = await read();
        if (FINISHED.has(item.status)) return item;
        if (context.now() > deadline)
            throw new CliError(`${late} did not finish within ${minutes} minutes.`, "timeout");
        await context.sleep(POLL_MS);
    }
}

const KIND_WORDS: Record<string, string> = { POSTGRES_PHYSICAL: ", continuous", VOLUME: ", Volume" };

/** RFC 3339 to the second, as `backups restore --to` takes it, so a listed time can be pasted there. */
const exactTime = (at: Date) => at.toISOString().replace(/\.\d{3}Z$/, "Z");

/** The time until which the latest passed Test restore held every write. */
const restorableUpTo = (at: Date | null) => (at ? `, restorable up to ${exactTime(at)}` : "");

function backupLine(backup: BackupApiModel) {
    const shown = backup.sizeBytes === null ? "" : `, ${size(backup.sizeBytes)}`;
    const tested = backup.verified === null ? "" : backup.verified ? ", restore test passed" : ", restore test FAILED";
    const error = backup.error ? `: ${backup.error}` : "";
    return `  ${backup.id}  ${exactTime(backup.createdAt)}  ${backup.status.toLowerCase()}${shown}${tested}${error}`;
}

export const backupsList: Command = {
    name: "backups list",
    changes: false,
    summary:
        "A service's backup schedules, its database's and its Volumes', and its latest Backups, by ID, whether each passed its restore test",
    usage: "[service]",
    ...ENVIRONMENT_OPTION,
    async run(context, input) {
        const { client, service: picked } = await linkedService(context, input);
        const result = await client.call(v1Contracts.listBackups, { params: { appId: picked.appId } });
        const schedules = result.schedules.map(
            (item) =>
                `  ${item.name}: ${item.schedule} UTC to ${item.storage}${KIND_WORDS[item.kind] ?? ""}${restorableUpTo(item.restorableUpTo)}${item.enabled ? "" : " (paused)"}`,
        );
        const backups = result.backups.map(backupLine);
        return {
            data: { service: picked.name, ...result },
            text: schedules.length
                ? ["Schedules:", ...schedules, "Latest Backups:", ...(backups.length ? backups : ["  none yet"])].join(
                      "\n",
                  )
                : `${picked.name} has no backup schedule. Add backup to it in fastploy.yaml.`,
        };
    },
};

export const backupsRun: Command = {
    name: "backups run",
    changes: true,
    summary: "Back a database up now, such as before a migration, and wait until the Backup finishes",
    usage: "<service>",
    options: { ...ENVIRONMENT_OPTION.options, ...WAIT_OPTIONS.options },
    help: { ...ENVIRONMENT_OPTION.help, "no-wait": "Return once the Backup starts", ...WAIT_OPTIONS.help },
    async run(context, input) {
        const { client, service: picked } = await linkedService(context, input);
        const minutes = timeoutMinutes(input);
        const { backupId } = await client.call(v1Contracts.startBackup, { params: { appId: picked.appId } });
        if (flag(input, "no-wait"))
            return { data: { service: picked.name, backupId }, text: `Backing up ${picked.name}: ${backupId}` };
        const read = () => client.call(v1Contracts.getBackup, { params: { appId: picked.appId, backupId } });
        return backupResult(
            picked.name,
            await waitUntilFinished(context, minutes, read, `The Backup of ${picked.name}`),
        );
    },
};

/** Exit 0 only when it completed, otherwise 1 with its error. */
function backupResult(service: string, backup: BackupApiModel) {
    const { id: backupId, status, sizeBytes, verified, error, finishedAt } = backup;
    const completed = status === "COMPLETED";
    return {
        data: { service, backupId, status, sizeBytes, verified, error, finishedAt },
        text: completed
            ? `${service}:${backupLine(backup)}`
            : `The Backup of ${service} ${status === "CANCELLED" ? "was cancelled" : "failed"}${error ? `: ${error}` : "."}`,
        exitCode: completed ? 0 : 1,
    };
}

export const backupsRestore: Command = {
    name: "backups restore",
    changes: true,
    summary:
        "Replace a database's data with one of its Backups, after Fastploy backs up the data it replaces, and wait until it finishes",
    usage: "<service> --backup <id> [--to latest|<time>]",
    options: {
        ...ENVIRONMENT_OPTION.options,
        backup: { type: "string" },
        to: { type: "string" },
        ...WAIT_OPTIONS.options,
    },
    help: {
        ...ENVIRONMENT_OPTION.help,
        backup: "The Backup to restore, by the ID fastploy backups list shows",
        to: "For a Continuous PostgreSQL Backup: latest, or a time after the Backup such as 2026-12-08T09:30:00Z, to restore to",
        "no-wait": "Return once the Restore starts",
        ...WAIT_OPTIONS.help,
    },
    async run(context, input) {
        const { client, service: picked } = await linkedService(context, input);
        const backupId = text(input, "backup");
        if (!backupId)
            throw new CliError("Name the Backup with --backup. fastploy backups list shows their IDs.", "usage");
        const to = restoreTarget(text(input, "to"));
        const minutes = timeoutMinutes(input);
        const as = to === "latest" ? " at its latest data" : to ? ` as of ${to}` : "";
        await confirm(context, `Replace all data in ${picked.name} with Backup ${backupId}${as}?`, {
            service: picked.name,
            backupId,
        });
        const { restoreId } = await client.call(v1Contracts.restoreBackup, {
            params: { appId: picked.appId, backupId },
            body: to ? { to } : {},
        });
        if (flag(input, "no-wait"))
            return {
                data: { service: picked.name, backupId, restoreId },
                text: `Restoring ${picked.name}: ${restoreId}`,
            };
        const read = () => client.call(v1Contracts.getRestore, { params: { appId: picked.appId, restoreId } });
        return restoreResult(
            picked.name,
            await waitUntilFinished(context, minutes, read, `The restore of ${picked.name}`),
        );
    },
};

/** `latest`, or any time `Date` reads, as the RFC 3339 the API takes. */
function restoreTarget(to: string | undefined) {
    if (to === undefined || to === "latest") return to;
    const at = new Date(to);
    if (Number.isNaN(at.getTime()))
        throw new CliError(`--to takes latest or a time such as 2026-12-08T09:30:00Z; ${to} is neither.`, "usage");
    return at.toISOString();
}

export const backupsRestoreNew: Command = {
    name: "backups restore-new",
    changes: true,
    summary:
        "Restore one of a database's Backups into a database Fastploy adds next to it, without changing the database, and wait until it finishes",
    usage: "<service> --backup <id> [--name <name>]",
    options: {
        ...ENVIRONMENT_OPTION.options,
        backup: { type: "string" },
        name: { type: "string" },
        ...WAIT_OPTIONS.options,
    },
    help: {
        ...ENVIRONMENT_OPTION.help,
        backup: "The Backup to restore, by the ID fastploy backups list shows",
        name: "The new database's name (the service's own with -restored)",
        "no-wait": "Return once the new database is added",
        ...WAIT_OPTIONS.help,
    },
    async run(context, input) {
        const { client, service: picked } = await linkedService(context, input);
        const backupId = text(input, "backup");
        if (!backupId)
            throw new CliError("Name the Backup with --backup. fastploy backups list shows their IDs.", "usage");
        const minutes = timeoutMinutes(input);
        const name = text(input, "name");
        const added = await client.call(v1Contracts.restoreBackupIntoNewDatabase, {
            params: { appId: picked.appId, backupId },
            body: name ? { name } : {},
        });
        const data = { service: picked.name, backupId, database: added.name, appId: added.appId };
        if (flag(input, "no-wait"))
            return {
                data: { ...data, restoreId: added.restoreId },
                text: `Added ${added.name}; it restores Backup ${backupId} once it runs: ${added.restoreId}`,
            };
        const read = () =>
            client.call(v1Contracts.getRestore, { params: { appId: added.appId, restoreId: added.restoreId } });
        const restore = await waitUntilFinished(context, minutes, read, `The restore into ${added.name}`);
        const completed = restore.status === "COMPLETED";
        return {
            data: {
                ...data,
                restoreId: restore.id,
                status: restore.status,
                error: restore.error,
                finishedAt: restore.finishedAt,
            },
            text: completed
                ? `Restored Backup ${backupId} of ${picked.name} into the new database ${added.name}. ${picked.name} did not change.`
                : `The restore into ${added.name} ${restore.status === "CANCELLED" ? "was cancelled" : "failed"}${restore.error ? `: ${restore.error}` : "."}`,
            exitCode: completed ? 0 : 1,
        };
    },
};

const RECOVERED_TO = {
    STOP: "when the restore stopped the database",
    ARCHIVE: "the newest data its Backups can restore, as the database couldn't be stopped cleanly",
} as const;

/** A Continuous PostgreSQL restore's point: until when it holds every write, where it replayed to, and its WAL. */
function recoveredPoint(restore: RestoreApiModel) {
    const { recoveredTo, recoveredLsn } = restore;
    const { until, lastWrite } = restoredData(restore);
    return [
        until && `as of ${formatDateTime(until, true)}`,
        recoveredTo && RECOVERED_TO[recoveredTo],
        `WAL ${recoveredLsn}`,
        lastWrite && `last written ${formatDateTime(lastWrite, true)}`,
    ]
        .filter(Boolean)
        .join(", ");
}

/** Exit 0 only when it completed, otherwise 1 with its error. */
function restoreResult(service: string, restore: RestoreApiModel) {
    const { id: restoreId, backupId, status, safetyBackupId, error, finishedAt } = restore;
    const { recoveredAt, completeUntil, recoveredLsn, recoveredTo } = restore;
    const completed = status === "COMPLETED";
    // A Continuous PostgreSQL restore saves the Volume it replaces instead, which Undo restore brings back.
    const undo = safetyBackupId
        ? ` The data it replaced is Backup ${safetyBackupId}; restore that to undo it.`
        : recoveredLsn
          ? ` Its data is ${recoveredPoint(restore)}; Undo restore on the Backups page brings back the data it replaced.`
          : "";
    return {
        data: {
            service,
            restoreId,
            backupId,
            status,
            safetyBackupId,
            recoveredAt,
            completeUntil,
            recoveredLsn,
            recoveredTo,
            error,
            finishedAt,
        },
        text: completed
            ? `Restored ${service} from Backup ${backupId}.${undo}`
            : `The restore of ${service} ${status === "CANCELLED" ? "was cancelled" : "failed"}${error ? `: ${error}` : "."}`,
        exitCode: completed ? 0 : 1,
    };
}
