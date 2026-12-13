import {
    earliestMove,
    isMassSuspicion,
    LEASE_MS,
    type LossEvidence,
    type LossMember,
    MOVE_WAIT_MS,
    moveTime,
    serverLossVerdict,
    VOUCHED_AFTER_MS,
} from "./server-loss.utils";

const T0 = new Date("2026-12-07T10:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const MOVE = { decision: "move", since: T0 };

function member(serverId: string, overrides: Partial<LossMember> = {}): LossMember {
    return {
        serverId,
        connected: true,
        renewedAt: at(MOVE_WAIT_MS.cron),
        watchingSince: at(-3_600_000),
        contactAt: at(-5_000),
        ...overrides,
    };
}

function evidence(overrides: Partial<LossEvidence> = {}): LossEvidence {
    return {
        kind: "cron",
        t0: T0,
        now: at(MOVE_WAIT_MS.cron),
        observingSince: at(-3_600_000),
        allRenewedSince: true,
        monotonic: { observedMs: 1_000, nowMs: 1_000 + MOVE_WAIT_MS.cron },
        signals: { noSession: true, noHandshake: true, outsideProbeFails: true },
        disturbed: false,
        members: [member("b")],
        ...overrides,
    };
}

describe("serverLossVerdict", () => {
    it("moves when every rule holds", () => {
        expect(serverLossVerdict(evidence())).toEqual(MOVE);
    });

    describe("the wait, on the database's clock and the worker's monotonic clock", () => {
        it.each([
            ["cron", MOVE_WAIT_MS.cron - 1, MOVE_WAIT_MS.cron, "WAIT_DATABASE"],
            ["cron", MOVE_WAIT_MS.cron, MOVE_WAIT_MS.cron - 1, "WAIT_MONOTONIC"],
            ["cron", MOVE_WAIT_MS.cron, MOVE_WAIT_MS.cron, "move"],
            ["postgres", MOVE_WAIT_MS.cron, MOVE_WAIT_MS.postgres, "WAIT_DATABASE"],
            ["postgres", MOVE_WAIT_MS.postgres - 1, MOVE_WAIT_MS.postgres, "WAIT_DATABASE"],
            ["postgres", MOVE_WAIT_MS.postgres, MOVE_WAIT_MS.postgres - 1, "WAIT_MONOTONIC"],
            ["postgres", MOVE_WAIT_MS.postgres, MOVE_WAIT_MS.postgres, "move"],
        ] as const)("%s at T0 + %i ms, %i ms monotonic: %s", (kind, databaseMs, monotonicMs, expected) => {
            const verdict = serverLossVerdict(
                evidence({
                    kind,
                    now: at(databaseMs),
                    monotonic: { observedMs: 0, nowMs: monotonicMs },
                    members: [member("b", { renewedAt: at(MOVE_WAIT_MS[kind]) })],
                }),
            );
            expect(verdict.decision === "move" ? "move" : "reason" in verdict && verdict.reason).toBe(expected);
        });

        it("a forward jump of the database's clock does not shorten the wait", () => {
            // The database clock says an hour passed; the worker has seen only ten seconds since it observed T0.
            const verdict = serverLossVerdict(
                evidence({ now: at(3_600_000), monotonic: { observedMs: 0, nowMs: 10_000 } }),
            );
            expect(verdict).toEqual({ decision: "wait", reason: "WAIT_MONOTONIC" });
        });
    });

    describe("the outage clamp", () => {
        const since = at(60_000);

        it("counts T0 from when the worker started observing, never earlier", () => {
            expect(moveTime({ kind: "cron", t0: T0, observingSince: since })).toEqual(at(60_000 + MOVE_WAIT_MS.cron));
            expect(moveTime({ kind: "cron", t0: since, observingSince: T0 })).toEqual(at(60_000 + MOVE_WAIT_MS.cron));
            const early = evidence({ observingSince: since, now: at(60_000 + MOVE_WAIT_MS.cron - 1) });
            expect(serverLossVerdict(early)).toEqual({ decision: "wait", reason: "WAIT_DATABASE" });
        });

        it("waits a full lease after the worker started unless every Server renewed since", () => {
            const outage = { observingSince: since, allRenewedSince: false };
            const before = evidence({ ...outage, now: at(60_000 + LEASE_MS - 1) });
            expect(serverLossVerdict(before)).toEqual({ decision: "wait", reason: "OUTAGE" });
            const renewed = evidence({ ...outage, allRenewedSince: true, now: at(60_000 + LEASE_MS - 1) });
            expect(serverLossVerdict(renewed)).toEqual({ decision: "wait", reason: "WAIT_DATABASE" });
            const lease = evidence({
                ...outage,
                now: at(60_000 + MOVE_WAIT_MS.cron),
                members: [member("b", { renewedAt: at(60_000 + MOVE_WAIT_MS.cron) })],
            });
            expect(serverLossVerdict(lease)).toEqual(MOVE);
        });
    });

    describe("the signals and the view", () => {
        it.each([
            { noSession: false, noHandshake: true, outsideProbeFails: true },
            { noSession: true, noHandshake: false, outsideProbeFails: true },
            { noSession: true, noHandshake: true, outsideProbeFails: false },
        ])("waits unless all three signals say lost: %o", (signals) => {
            expect(serverLossVerdict(evidence({ signals }))).toEqual({ decision: "wait", reason: "NOT_LOST" });
        });

        it("blocks after a gateway restart or mass suspicion", () => {
            expect(serverLossVerdict(evidence({ disturbed: true }))).toEqual({
                decision: "blocked",
                reason: "DISTURBED",
            });
        });

        it("never moves on a one-Server Compute", () => {
            expect(serverLossVerdict(evidence({ members: [] }))).toEqual({
                decision: "blocked",
                reason: "NO_TAKEOVER_SET",
            });
        });
    });

    describe("the evidence of every takeover-set member", () => {
        const verdictWith = (...members: LossMember[]) => serverLossVerdict(evidence({ members }));

        it("blocks on a member silent to the control plane", () => {
            expect(verdictWith(member("b"), member("c", { connected: false }))).toEqual({
                decision: "blocked",
                reason: "MEMBER_SILENT",
                serverId: "c",
            });
        });

        it("waits for a report made at or after the move's time, then calls the member silent", () => {
            const stale = member("c", { renewedAt: at(MOVE_WAIT_MS.cron - 1) });
            expect(verdictWith(member("b"), stale)).toEqual({ decision: "wait", reason: "EVIDENCE" });
            const later = evidence({ members: [stale], now: at(MOVE_WAIT_MS.cron + 30_000) });
            expect(serverLossVerdict(later)).toEqual({ decision: "wait", reason: "EVIDENCE" });
            const silent = evidence({ members: [stale], now: at(MOVE_WAIT_MS.cron + 30_001) });
            expect(serverLossVerdict(silent)).toMatchObject({ decision: "blocked", reason: "MEMBER_SILENT" });
            const never = evidence({
                members: [member("c", { renewedAt: null })],
                now: at(MOVE_WAIT_MS.cron + 30_001),
            });
            expect(serverLossVerdict(never)).toMatchObject({ decision: "blocked", reason: "MEMBER_SILENT" });
        });

        it("blocks on a contact at or after T0 + L - P - P/2, which may have kept the lost Server running past T0 + L", () => {
            expect(VOUCHED_AFTER_MS).toBe(75_000);
            const vouched = at(VOUCHED_AFTER_MS);
            expect(verdictWith(member("b", { contactAt: vouched }))).toMatchObject({ reason: "MEMBER_CONTACTED" });
            expect(verdictWith(member("b"), member("c", { contactAt: at(LEASE_MS) }))).toMatchObject({
                reason: "MEMBER_CONTACTED",
                serverId: "c",
            });
            const before = at(VOUCHED_AFTER_MS - 1);
            expect(verdictWith(member("b", { contactAt: before }))).toEqual({ decision: "move", since: before });
        });

        it("moves a Server that probed its peers for a while after its last renewal, as a sudden power-off leaves it", () => {
            // The Server went off 8 s after T0; its due times up to the last contact may have fired there, so the new
            // owner fires only those after it.
            const dying = [member("b", { contactAt: at(8_000) }), member("c", { contactAt: at(3_000) })];
            expect(verdictWith(...dying)).toEqual({ decision: "move", since: at(8_000) });
            expect(verdictWith(member("b", { contactAt: at(-5_000) }))).toEqual(MOVE);
            expect(verdictWith(member("b", { contactAt: null }))).toEqual(MOVE);
        });

        it("blocks on a member that started watching after T0 + L - P - P/2, as one added or restarted since", () => {
            const added = member("d", { watchingSince: at(VOUCHED_AFTER_MS + 1), contactAt: null });
            expect(verdictWith(member("b"), added)).toEqual({
                decision: "blocked",
                reason: "MEMBER_NOT_WATCHING",
                serverId: "d",
            });
            expect(verdictWith(member("d", { watchingSince: null }))).toMatchObject({ reason: "MEMBER_NOT_WATCHING" });
            expect(verdictWith(member("d", { watchingSince: T0, contactAt: null }))).toEqual(MOVE);
        });

        it("fires nothing the lost Server may have fired: a member's contacts before its restart may be missing", () => {
            // A contact in the P before d's restart may not have been kept, and the lost Server may have fired a due
            // time on its answer.
            const restarted = member("d", { watchingSince: at(30_000), contactAt: at(20_000) });
            expect(verdictWith(member("b"), restarted)).toEqual({ decision: "move", since: at(30_000) });
            expect(verdictWith(member("d", { watchingSince: at(VOUCHED_AFTER_MS), contactAt: null }))).toEqual({
                decision: "move",
                since: at(VOUCHED_AFTER_MS),
            });
        });

        it("blocks on a member removed during the partition, which no longer reports", () => {
            const removed = member("e", { connected: false, renewedAt: null, watchingSince: null, contactAt: null });
            expect(verdictWith(member("b"), removed)).toMatchObject({ reason: "MEMBER_SILENT", serverId: "e" });
        });

        it("a blocked member outweighs one still to report", () => {
            const pending = member("b", { renewedAt: at(0) });
            expect(verdictWith(pending, member("c", { contactAt: at(VOUCHED_AFTER_MS) }))).toMatchObject({
                decision: "blocked",
                serverId: "c",
            });
        });
    });
});

describe("isMassSuspicion", () => {
    it.each([
        [[0, 10_000], 3, true],
        [[0, 10_001], 3, false],
        [[0, 5_000], 4, false],
        [[0, 5_000, 9_000], 4, true],
        [[20_000, 0, 25_000], 4, false],
        [[0], 1, true],
        [[], 2, false],
    ])("suspicions at %o of %i Servers: %s", (offsets, servers, expected) => {
        expect(isMassSuspicion(offsets.map(at), servers)).toBe(expected);
    });
});

describe("earliestMove", () => {
    const base = { kind: "postgres" as const, t0: T0, observingSince: at(-3_600_000) };
    const wait = MOVE_WAIT_MS.postgres;

    it("ends the wait on both clocks, never before now", () => {
        // The database's clock ends it.
        expect(earliestMove({ ...base, now: at(60_000), monotonic: { observedMs: 0, nowMs: 120_000 } })).toEqual(
            at(wait),
        );
        // The worker saw the loss late, so its own clock ends it later.
        expect(earliestMove({ ...base, now: at(300_000), monotonic: { observedMs: 0, nowMs: 0 } })).toEqual(
            at(300_000 + wait),
        );
        // Both have passed: now.
        expect(
            earliestMove({ ...base, now: at(wait + 20_000), monotonic: { observedMs: 0, nowMs: wait + 20_000 } }),
        ).toEqual(at(wait + 20_000));
    });
});
