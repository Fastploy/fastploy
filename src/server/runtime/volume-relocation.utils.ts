import { dateFormat } from "@/shared/format/date";
import { dataUpToWords, lossWindowWords } from "@/shared/utils/server-loss.utils";
import { SizeConverter } from "@/shared/utils/size-converter.utils";
import { CAUGHT_UP_MS } from "../backups/wal-archive.utils";

const utc = dateFormat("UTC");
const { formatDateTime } = utc;

export const RETURNED_KEPT_MS = 7 * 24 * 3_600_000;
export const DEPLOY_WAIT_MS = 30 * 60_000;
/** A failed try waits twice as long as the one before it, from 5 minutes up to an hour. */
const FIRST_RETRY_MS = 5 * 60_000;
const LAST_RETRY_MS = 60 * 60_000;
/** After this many failed tries the cause is likely to stay, such as a damaged Backup, so a person takes over. */
const RELOCATION_TRIES = 5;

export type RecoveryPhase = "RESTORING" | "DEPLOYING" | "DATABASE" | "COMPLETED" | "FAILED";
export const SWAPPED_PHASES: RecoveryPhase[] = ["DEPLOYING", "DATABASE", "COMPLETED"];
export const OPEN_PHASES: RecoveryPhase[] = ["RESTORING", "DEPLOYING", "DATABASE"];

export type RecoverySourceKind = "CONTINUOUS" | "VOLUME_BACKUP" | "DATABASE_BACKUP" | "EMPTY";

export type Candidate = { artifactId: string; at: Date };

/** A database's logical Backup restores into the new, empty database once it runs. */
export function chooseSource(candidates: { continuous?: Candidate; volume?: Candidate; logical?: Candidate }): {
    kind: RecoverySourceKind;
    artifactId: string | null;
    at: Date | null;
} {
    const { continuous, volume, logical } = candidates;
    if (continuous) return { kind: "CONTINUOUS", ...continuous };
    if (logical && (!volume || logical.at > volume.at)) return { kind: "DATABASE_BACKUP", ...logical };
    if (volume) return { kind: "VOLUME_BACKUP", ...volume };
    return { kind: "EMPTY", artifactId: null, at: null };
}

/** Until when a database's Backups are known to hold every write, and the last commit they hold. */
export type ArchiveEvidence = { confirmedAt: Date | null; lastCommitAt: Date | null };

/**
 * Whether committed data could be missing: its stream had not confirmed the archive for 5 minutes. A commit's time says
 * nothing about it: an idle database's is old though nothing is missing, and a recent one may have others after it.
 */
export function archiveLagged(t0: Date, { confirmedAt }: ArchiveEvidence): boolean {
    return !confirmedAt || t0.getTime() - confirmedAt.getTime() >= CAUGHT_UP_MS;
}

export function archiveLaggedWords(server: string, t0: Date, { confirmedAt, lastCommitAt }: ArchiveEvidence): string {
    const lost = `${server} was lost at ${formatDateTime(t0, true)}`;
    const confirmed = confirmedAt
        ? `its Backups were last confirmed to hold every write at ${formatDateTime(confirmedAt, true)}, more than 5 minutes before ${lost}`
        : `nothing confirmed that its Backups hold every write made before ${lost}`;
    const last = lastCommitAt ? ` The last commit they hold was made at ${formatDateTime(lastCommitAt, true)}.` : "";
    return `Fastploy did not restore it on another Server by itself: ${confirmed}, so later writes may be missing from them.${last}`;
}

export function archiveUnreadWords(): string {
    return "Fastploy can't read its continuous Backups in their storage, so it doesn't know yet which writes they hold. It tries again every minute.";
}

export const restoredDataWords = (restored: Parameters<typeof dataUpToWords>[1]) => dataUpToWords(utc, restored);

export const lostWindowWords = (loss: Parameters<typeof lossWindowWords>[1]) => lossWindowWords(utc, loss);

export function newestTime(times: (Date | null | undefined)[]): Date | null {
    return times.reduce<Date | null>((newest, at) => (at && (!newest || at > newest) ? at : newest), null);
}

export function oldestDataTime(times: (Date | null)[]): Date | null {
    if (times.length === 0 || times.some((at) => at === null)) return null;
    return new Date(Math.min(...times.map((at) => (at as Date).getTime())));
}

export function bestTarget<T extends { id: string; refusal: string | null; roomBytes: number | null }>(
    targets: T[],
): T | undefined {
    return targets
        .filter(({ refusal }) => !refusal)
        .sort((a, b) => (b.roomBytes ?? 0) - (a.roomBytes ?? 0) || a.id.localeCompare(b.id))[0];
}

/** A database's earlier restores elsewhere after the same loss. */
type PastRecovery = {
    kind: string;
    phase: string;
    error: string | null;
    finishedAt: Date | null;
    restores: { volumePhase: string | null }[];
};

type RelocationTurn =
    | { kind: "DONE" }
    | { kind: "TRY" }
    | { kind: "WAIT"; at: Date; error: string | null }
    | { kind: "STOPPED"; error: string | null; tries: number };

export const hasSwapped = (recovery: Pick<PastRecovery, "restores">) =>
    recovery.restores.some(({ volumePhase }) => volumePhase === "SWAPPED");

/** An archive that lagged records a failed recovery without restores. */
const settles = (recovery: PastRecovery) =>
    recovery.phase !== "FAILED" ||
    hasSwapped(recovery) ||
    (recovery.kind === "AUTOMATIC" && recovery.restores.length === 0);

/**
 * A restore elsewhere that failed before its swap changed nothing, so the database relocates by itself again: later
 * after each failure, and at most RELOCATION_TRIES times. One under way or swapped, or an archive that lagged, ends its
 * turns; a failed Restore on another Server a person started does not count.
 */
export function relocationTurn(past: PastRecovery[], now: Date): RelocationTurn {
    if (past.some(settles)) return { kind: "DONE" };
    const failed = past
        .filter(({ kind }) => kind === "AUTOMATIC")
        .sort((a, b) => (a.finishedAt?.getTime() ?? 0) - (b.finishedAt?.getTime() ?? 0));
    const last = failed.at(-1);
    if (!last) return { kind: "TRY" };
    if (failed.length >= RELOCATION_TRIES) return { kind: "STOPPED", error: last.error, tries: failed.length };
    const wait = Math.min(LAST_RETRY_MS, FIRST_RETRY_MS * 2 ** (failed.length - 1));
    const at = new Date((last.finishedAt ?? now).getTime() + wait);
    return at <= now ? { kind: "TRY" } : { kind: "WAIT", at, error: last.error };
}

export function relocationTurnWords(turn: RelocationTurn): string | undefined {
    const error = turn.kind === "WAIT" || turn.kind === "STOPPED" ? (turn.error ?? "no reason was given.") : "";
    if (turn.kind === "WAIT")
        return `Restoring it on another Server by itself failed: ${error} Fastploy tries again at ${formatDateTime(turn.at, true)}.`;
    if (turn.kind === "STOPPED")
        return `Restoring it on another Server by itself failed ${turn.tries} times, so Fastploy stopped trying: ${error}`;
    return undefined;
}

/** A database on a Server whose loss is confirmed waits out the lease, then moves by itself. */
export function relocationWaitWords(server: string, moveAt: Date): string {
    return `If ${server} is still gone at ${formatDateTime(moveAt)}, Fastploy then restores the database on another Server by itself from its latest Backups.`;
}

const readable = (bytes: number) => SizeConverter.convertBytesToReadableSize(Math.max(bytes, 0));

/** Why none of the Servers that may take the database over takes it now. */
export function noTargetWords(
    server: string,
    neededBytes: number,
    targets: { name: string; roomBytes: number | null }[],
): string {
    const [most] = targets
        .flatMap(({ name, roomBytes }) => (roomBytes === null ? [] : [{ name, roomBytes }]))
        .sort((a, b) => b.roomBytes - a.roomBytes);
    if (most && most.roomBytes >= neededBytes)
        return `No Server that confirmed ${server} is gone can take it now: those with room are not connected or take no new Apps. Fastploy restores it on another Server by itself once one can.`;
    const room = most ? ` (the most room is ${readable(most.roomBytes)}, on ${most.name})` : "";
    return `No Server that confirmed ${server} is gone has room for its ${readable(neededBytes)} of Volumes${room}. Fastploy restores it on another Server by itself once one has: delete Volumes on another Server, or add a Server.`;
}
