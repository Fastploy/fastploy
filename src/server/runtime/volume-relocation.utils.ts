import { dateFormat } from "@/shared/format/date";
import { dataUpToWords, lossWindowWords } from "@/shared/utils/server-loss.utils";
import { SizeConverter } from "@/shared/utils/size-converter.utils";

const utc = dateFormat("UTC");
const { formatDateTime } = utc;

/** Otherwise the WAL stream had fallen behind, and writes the archive never got would be lost silently. */
const ARCHIVE_LAG_MS = 5 * 60_000;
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

/** `end` is the last commit its Backups restore, which may be older than the newest WAL they hold. */
export function archiveLagged(t0: Date, end: Date): boolean {
    return t0.getTime() - end.getTime() >= ARCHIVE_LAG_MS;
}

export function archiveLaggedWords(server: string, t0: Date, end: Date): string {
    return `Fastploy did not restore it on another Server by itself: its Backups restore its writes up to ${formatDateTime(end, true)}, more than 5 minutes before ${server} was lost at ${formatDateTime(t0, true)}, so later writes may be missing from them.`;
}

export function archiveUnreadWords(): string {
    return "Fastploy can't read its continuous Backups in their storage, so it doesn't know yet which writes they hold. It tries again every minute.";
}

export function lastCommitWords(at: Date | null): string {
    return at ? dataUpToWords(utc, at) : "Its last replayed commit is not known.";
}

export function lostWindowWords(server: string, t0: Date, dataUpTo: Date | null, empty: boolean): string {
    return lossWindowWords(utc, { server, lostAt: t0, dataUpTo, empty });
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
