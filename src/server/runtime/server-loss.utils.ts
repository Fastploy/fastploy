import * as z from "zod";

/** The Agent fences its Cron jobs and Continuous PostgreSQL by these numbers, defined here and nowhere else. */

/** L: the lease, renewed by the answer to every heartbeat. */
export const LEASE_MS = 90_000;
/**
 * Its contacts then cover the time up to 30 s before its renewal, which the verdict relies on. A heartbeat held up
 * longer still records its Runs, but renews nothing.
 */
export const HEARTBEAT_FRESH_MS = 30_000;
/** G (30 s) is the Agent's alone (agent/internal/runtime/lease.go). */
const HEARTBEAT_MS = 15_000;
/** P: how recent a member's answer must be to keep an Agent's expired lease running; it probes every P/2. */
const PROBE_MS = 10_000;
/** lease.go's `answerWithin`. */
const ANSWER_WITHIN_MS = PROBE_MS / 2;
/**
 * L - P - P/2 (75 s): past T0 + L the Agent runs only while a member answered, within P/2, a probe it sent within the
 * last P.
 */
export const VOUCHED_AFTER_MS = LEASE_MS - PROBE_MS - ANSWER_WITHIN_MS;
/** L + G and a 60 s margin for Cron jobs. */
export const MOVE_WAIT_MS = { cron: 180_000, postgres: 600_000 } as const;
const MASS_SUSPICION_WINDOW_MS = 10_000;

/** Past the move's time, a member that has not reported again within two heartbeats is silent. */
const EVIDENCE_WAIT_MS = 2 * HEARTBEAT_MS;

export type FenceableKind = keyof typeof MOVE_WAIT_MS;

export const leaseContactsZodModel = z.array(z.object({ server: z.string(), at: z.iso.datetime().nullable() }));

export type LossMember = {
    serverId: string;
    connected: boolean;
    renewedAt: Date | null;
    watchingSince: Date | null;
    /** Never earlier than the real contact. */
    contactAt: Date | null;
};

export type LossEvidence = {
    kind: FenceableKind;
    t0: Date;
    now: Date;
    observingSince: Date;
    allRenewedSince: boolean;
    /** CLOCK_MONOTONIC, in milliseconds. */
    monotonic: { observedMs: number; nowMs: number };
    signals: { noSession: boolean; noHandshake: boolean; outsideProbeFails: boolean };
    disturbed: boolean;
    members: LossMember[];
};

export type LossBlock = "NO_TAKEOVER_SET" | "DISTURBED" | "MEMBER_SILENT" | "MEMBER_NOT_WATCHING" | "MEMBER_CONTACTED";
/** RESTORED: the control plane was restored, and its Compute waits for every Agent's epochs. */
type LossWait = "NOT_LOST" | "OUTAGE" | "WAIT_DATABASE" | "WAIT_MONOTONIC" | "EVIDENCE" | "RESTORED";

export type LossVerdict =
    /**
     * The lost Server fired no due time after `since`: a Run needs a round trip that started at or after its due time.
     */
    | { decision: "move"; since: Date }
    | { decision: "wait"; reason: LossWait }
    | { decision: "blocked"; reason: LossBlock; serverId?: string };

export function isMassSuspicion(suspectedAt: readonly Date[], servers: number): boolean {
    const times = suspectedAt.map((at) => at.getTime()).sort((a, b) => a - b);
    const needed = Math.floor(servers / 2) + 1;
    for (let first = 0; first + needed - 1 < times.length; first += 1) {
        const last = times[first + needed - 1] as number;
        if (last - (times[first] as number) <= MASS_SUSPICION_WINDOW_MS) return true;
    }
    return false;
}

/** Never earlier than the worker started observing. */
export function moveTime(evidence: Pick<LossEvidence, "kind" | "t0" | "observingSince">): Date {
    const start = Math.max(evidence.t0.getTime(), evidence.observingSince.getTime());
    return new Date(start + MOVE_WAIT_MS[evidence.kind]);
}

/** The end of the wait on both clocks, never before now; the members' word may still hold the move after it. */
export function earliestMove(
    evidence: Pick<LossEvidence, "kind" | "t0" | "observingSince" | "now" | "monotonic">,
): Date {
    const { nowMs, observedMs } = evidence.monotonic;
    const monotonicLeft = Math.max(MOVE_WAIT_MS[evidence.kind] - (nowMs - observedMs), 0);
    return new Date(Math.max(moveTime(evidence).getTime(), evidence.now.getTime() + monotonicLeft));
}

type Held = Exclude<LossVerdict, { decision: "move" }>;

function memberVerdict(member: LossMember, t0: Date, moveAt: Date, now: Date): Held | null {
    const block = (reason: LossBlock): Held => ({ decision: "blocked", reason, serverId: member.serverId });
    if (!member.connected) return block("MEMBER_SILENT");
    if (!member.renewedAt || member.renewedAt < moveAt) {
        return now.getTime() > moveAt.getTime() + EVIDENCE_WAIT_MS
            ? block("MEMBER_SILENT")
            : { decision: "wait", reason: "EVIDENCE" };
    }
    const vouched = t0.getTime() + VOUCHED_AFTER_MS;
    if (!member.watchingSince || member.watchingSince.getTime() > vouched) return block("MEMBER_NOT_WATCHING");
    if (member.contactAt && member.contactAt.getTime() >= vouched) return block("MEMBER_CONTACTED");
    return null;
}

/** The lost Server fired no due time after it. */
function firedNothingAfter(t0: Date, members: LossMember[]): Date {
    const times = members.flatMap(({ contactAt, watchingSince }) => [contactAt, watchingSince]);
    return new Date(Math.max(t0.getTime(), ...times.map((at) => at?.getTime() ?? 0)));
}

/**
 * Only when all three signals say it is lost, nothing disturbed the view, the wait has passed on both clocks, and every
 * takeover-set member confirms it last heard from the lost Server before T0 + L - P - P/2: the lost Server was fenced
 * by T0 + L.
 */
export function serverLossVerdict(evidence: LossEvidence): LossVerdict {
    const { signals, now, members, t0 } = evidence;
    if (members.length === 0) return { decision: "blocked", reason: "NO_TAKEOVER_SET" };
    if (!(signals.noSession && signals.noHandshake && signals.outsideProbeFails)) {
        return { decision: "wait", reason: "NOT_LOST" };
    }
    if (evidence.disturbed) return { decision: "blocked", reason: "DISTURBED" };
    if (!evidence.allRenewedSince && now.getTime() < evidence.observingSince.getTime() + LEASE_MS) {
        return { decision: "wait", reason: "OUTAGE" };
    }
    const moveAt = moveTime(evidence);
    if (now < moveAt) return { decision: "wait", reason: "WAIT_DATABASE" };
    if (evidence.monotonic.nowMs - evidence.monotonic.observedMs < MOVE_WAIT_MS[evidence.kind]) {
        return { decision: "wait", reason: "WAIT_MONOTONIC" };
    }
    const held = members.flatMap((member) => memberVerdict(member, t0, moveAt, now) ?? []);
    return (
        held.find(({ decision }) => decision === "blocked") ??
        held[0] ?? { decision: "move", since: firedNothingAfter(t0, members) }
    );
}
