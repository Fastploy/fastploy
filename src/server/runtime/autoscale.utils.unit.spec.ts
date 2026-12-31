import {
    AUTOSCALE_PERIOD_MS,
    type AutoscaleHistory,
    type AutoscaleRange,
    type AutoscaleReplica,
    nextReplicas,
    recommendFromCpu,
    SCALE_DOWN_WINDOW_MS,
    type ScaleDecision,
    scaleEvents,
    startHistory,
    UNREAD_WARNING_MS,
} from "./autoscale.utils";

const T0 = Date.parse("2026-12-08T10:00:00Z");
const RANGE: AutoscaleRange = { min: 2, max: 10, cpuPercent: 70 };
/** Half a core reserved per Replica: the 70 % target is 0.35 cores each. */
const RESERVATION = 0.5;

const ready = (cpuCores?: number): AutoscaleReplica => ({ available: true, cpuCores });
const starting: AutoscaleReplica = { available: false };

const recommend = (current: number, replicas: AutoscaleReplica[], cpuPercent = 70) =>
    recommendFromCpu({ current, reservationCores: RESERVATION, cpuPercent, replicas });

describe("recommendFromCpu", () => {
    it("wants the Replicas that bring the available ones' CPU to the target", () => {
        expect(recommend(2, [ready(0.7), ready(0.7)])).toEqual({ replicas: 4, utilization: 140 });
        expect(recommend(4, [ready(0.1), ready(0.1), ready(0.1), ready(0.1)])).toEqual({
            replicas: 2,
            utilization: 20,
        });
    });

    it("changes nothing within 10 % of the target", () => {
        expect(recommend(3, [ready(0.38), ready(0.38), ready(0.38)])).toEqual({ replicas: 3, utilization: 76 });
        expect(recommend(3, [ready(0.32), ready(0.32), ready(0.32)])).toEqual({ replicas: 3, utilization: 64 });
        expect(recommend(3, [ready(0.39), ready(0.39), ready(0.39)])).toEqual({ replicas: 4, utilization: 78 });
    });

    it("reads nothing without an available Replica with a reading, or without a reservation", () => {
        expect(recommend(2, [starting, ready()])).toEqual({ unread: true });
        expect(recommend(2, [])).toEqual({ unread: true });
        expect(recommendFromCpu({ current: 2, reservationCores: 0, cpuPercent: 70, replicas: [ready(0.5)] })).toEqual({
            unread: true,
        });
    });

    it("counts a Replica without a reading as idle on a scale-up", () => {
        expect(recommend(2, [ready(1), ready()])).toEqual({ replicas: 3, utilization: 200 });
    });

    it("counts a Replica without a reading as using all its reservation on a scale-down", () => {
        expect(recommend(3, [ready(0.05), ready(), ready(0.05)])).toEqual({ replicas: 2, utilization: 10 });
        expect(recommend(4, [ready(0.05), ready()])).toEqual({ replicas: 2, utilization: 10 });
    });

    it("keeps the count when a missing reading would turn the direction around", () => {
        expect(recommend(2, [ready(0.4), ready()])).toEqual({ replicas: 2, utilization: 80 });
    });

    it("counts Replicas not available yet as idle on a scale-up and leaves them out of a scale-down", () => {
        expect(recommend(4, [ready(1), ready(1), starting, starting])).toEqual({ replicas: 6, utilization: 200 });
        expect(recommend(4, [ready(0.05), ready(0.05), starting])).toEqual({ replicas: 1, utilization: 10 });
        expect(recommend(4, [ready(0.4), starting, starting, starting])).toEqual({ replicas: 4, utilization: 80 });
    });

    it("never recommends fewer when the corrected load still wants more, nor more when it wants fewer", () => {
        expect(recommend(5, [ready(0.75), starting, starting, starting, starting])).toEqual({
            replicas: 5,
            utilization: 150,
        });
        expect(recommend(1, [ready(0.1), ready()], 150)).toEqual({ replicas: 1, utilization: 20 });
        expect(recommend(5, [ready(0.1), ready()], 150)).toEqual({ replicas: 2, utilization: 20 });
    });
});

describe("nextReplicas", () => {
    const at = (tick: number) => T0 + tick * AUTOSCALE_PERIOD_MS;

    it("moves a count outside the range to its nearest bound at once", () => {
        const history = startHistory(T0, 12);
        expect(nextReplicas(history, { now: at(1), current: 12, range: RANGE, recommended: 12 })).toMatchObject({
            replicas: 10,
            limit: "RANGE",
        });
        expect(nextReplicas(history, { now: at(1), current: 1, range: RANGE })).toMatchObject({
            replicas: 2,
            limit: "RANGE",
        });
    });

    it("keeps the count without a recommendation", () => {
        const history = startHistory(T0, 4);
        expect(nextReplicas(history, { now: at(1), current: 4, range: RANGE })).toEqual({ replicas: 4, history });
    });

    it("scales up at once, by at most four or double per period", () => {
        let history = startHistory(T0, 2);
        let decision = nextReplicas(history, { now: at(1), current: 2, range: { ...RANGE, max: 50 }, recommended: 40 });
        expect(decision).toMatchObject({ replicas: 6, limit: "RATE" });
        history = decision.history;
        decision = nextReplicas(history, {
            now: at(1) + 5_000,
            current: 6,
            range: { ...RANGE, max: 50 },
            recommended: 40,
        });
        expect(decision.replicas).toBe(6);
        decision = nextReplicas(decision.history, {
            now: at(2) + 1,
            current: 6,
            range: { ...RANGE, max: 50 },
            recommended: 40,
        });
        expect(decision.replicas).toBe(12);
    });

    it("scales down only to the highest recommendation of the last 300 seconds", () => {
        let history = startHistory(T0, 6);
        const ticks = SCALE_DOWN_WINDOW_MS / AUTOSCALE_PERIOD_MS;
        let replicas = 6;
        for (let tick = 1; tick < ticks; tick++) {
            const decision = nextReplicas(history, { now: at(tick), current: replicas, range: RANGE, recommended: 2 });
            ({ replicas, history } = decision);
            expect(decision).toMatchObject({ replicas: 6, limit: "STABILIZED" });
        }
        const decision = nextReplicas(history, { now: at(ticks) + 1, current: replicas, range: RANGE, recommended: 2 });
        expect(decision).toMatchObject({ replicas: 2 });
    });

    it("keeps the minimum and the maximum whatever the CPU recommends", () => {
        const history: AutoscaleHistory = { recommendations: [], changes: [] };
        expect(nextReplicas(history, { now: at(1), current: 3, range: RANGE, recommended: 1 })).toMatchObject({
            replicas: 2,
            limit: "RANGE",
        });
        expect(nextReplicas(history, { now: at(1), current: 9, range: RANGE, recommended: 30 })).toMatchObject({
            replicas: 10,
            limit: "RANGE",
        });
        expect(nextReplicas(history, { now: at(1), current: 4, range: RANGE, recommended: 5 })).toEqual({
            replicas: 5,
            history: { recommendations: [{ at: at(1), replicas: 5 }], changes: [{ at: at(1), delta: 1 }] },
            limit: undefined,
        });
    });

    it("names the range only when a bound set the count", () => {
        const window: AutoscaleHistory = { recommendations: [{ at: at(1), replicas: 6 }], changes: [] };
        expect(nextReplicas(window, { now: at(2), current: 10, range: RANGE, recommended: 1 })).toMatchObject({
            replicas: 6,
            limit: "STABILIZED",
        });
        const history: AutoscaleHistory = { recommendations: [], changes: [] };
        expect(nextReplicas(history, { now: at(1), current: 2, range: RANGE, recommended: 30 })).toMatchObject({
            replicas: 6,
            limit: "RATE",
        });
    });
});

/** Every Replica takes an equal share of the load once available, one decision after it was added. */
function play(series: number[], range: AutoscaleRange, start = range.min) {
    let replicas = start;
    let available = start;
    let history = startHistory(T0, start);
    const counts: number[] = [];
    series.forEach((load, tick) => {
        const now = T0 + (tick + 1) * AUTOSCALE_PERIOD_MS;
        const share = load / available;
        const readings: AutoscaleReplica[] = [
            ...Array.from({ length: available }, () => ready(share)),
            ...Array.from({ length: replicas - available }, () => starting),
        ];
        const cpu = recommendFromCpu({
            current: replicas,
            reservationCores: RESERVATION,
            cpuPercent: range.cpuPercent,
            replicas: readings,
        });
        const decision = nextReplicas(history, {
            now,
            current: replicas,
            range,
            recommended: "unread" in cpu ? undefined : cpu.replicas,
        });
        available = Math.min(replicas, decision.replicas);
        ({ replicas, history } = decision);
        counts.push(replicas);
    });
    return counts;
}

const repeat = (load: number, ticks: number) => Array<number>(ticks).fill(load);

describe("recorded CPU series", () => {
    it("follows a morning ramp up and settles at the count the load needs", () => {
        const ramp = Array.from({ length: 12 }, (_, tick) => 0.5 + (3 * tick) / 11);
        const counts = play([...ramp, ...repeat(3.5, 8)], RANGE);
        expect(counts.at(-1)).toBe(10);
        expect(Math.max(...counts)).toBe(10);
        expect(counts.every((count, index) => index === 0 || count >= (counts[index - 1] ?? 0))).toBe(true);
    });

    it("rides out a 90-second spike: up at once, back down only after five calm minutes", () => {
        const counts = play([...repeat(0.6, 4), ...repeat(2.8, 6), ...repeat(0.6, 30)], RANGE);
        expect(counts.slice(3, 6)).toEqual([2, 6, 8]);
        const lastSpike = 9;
        expect(counts.slice(lastSpike, lastSpike + SCALE_DOWN_WINDOW_MS / AUTOSCALE_PERIOD_MS)).toEqual(repeat(8, 20));
        expect(counts.indexOf(2, lastSpike)).toBe(lastSpike + SCALE_DOWN_WINDOW_MS / AUTOSCALE_PERIOD_MS);
        expect(counts.at(-1)).toBe(2);
    });

    it("does not flap on a load that wobbles around the target", () => {
        const wobble = Array.from({ length: 40 }, (_, tick) => 1.4 * (tick % 2 === 0 ? 1.05 : 0.95));
        const counts = play(wobble, RANGE, 4);
        expect(new Set(counts)).toEqual(new Set([4]));
    });

    it("stays at the maximum under a load past it, and at the minimum when idle", () => {
        expect(new Set(play(repeat(9, 10), RANGE).slice(3))).toEqual(new Set([10]));
        expect(new Set(play(repeat(0, 30), RANGE, 2))).toEqual(new Set([2]));
    });
});

describe("scaleEvents", () => {
    const decided = (replicas: number, limit?: ScaleDecision["limit"]): ScaleDecision => ({
        replicas,
        history: startHistory(T0, replicas),
        limit,
    });
    const read = (utilization: number) => ({ replicas: 0, utilization });

    it("says what changed and why, in the App's events", () => {
        expect(scaleEvents({ current: 2, decision: decided(4), range: RANGE, cpu: read(140) })).toEqual([
            {
                reason: "SCALED_UP",
                message: "2 → 4 Replicas: CPU use was 140% of the CPU reserved, above the 70% target.",
                warning: false,
            },
        ]);
        expect(
            scaleEvents({ current: 2, decision: decided(6, "RATE"), range: RANGE, cpu: read(400) })[0]?.message,
        ).toBe(
            "2 → 6 Replicas: CPU use was 400% of the CPU reserved, above the 70% target. Autoscaling adds at most 4 Replicas, or doubles them, every 15 seconds.",
        );
        expect(
            scaleEvents({ current: 9, decision: decided(10, "RANGE"), range: RANGE, cpu: read(200) })[0]?.message,
        ).toBe("9 → 10 Replicas: CPU use was 200% of the CPU reserved, above the 70% target. 10 is the most it runs.");
        expect(scaleEvents({ current: 4, decision: decided(3), range: RANGE, cpu: read(30) })).toEqual([
            {
                reason: "SCALED_DOWN",
                message:
                    "4 → 3 Replicas: CPU use stayed below the 70% target for 5 minutes and is 30% of the CPU reserved now.",
                warning: false,
            },
        ]);
        expect(scaleEvents({ current: 4, decision: decided(2, "RANGE"), range: RANGE, cpu: read(5) })[0]?.message).toBe(
            "4 → 2 Replicas: CPU use stayed below the 70% target for 5 minutes and is 5% of the CPU reserved now. 2 is the fewest it runs.",
        );
        expect(scaleEvents({ current: 1, decision: decided(2, "RANGE"), range: RANGE, cpu: { unread: true } })).toEqual(
            [
                {
                    reason: "SCALED_UP",
                    message: "1 → 2 Replicas: the App runs between 2 and 10 Replicas.",
                    warning: false,
                },
            ],
        );
    });

    it("records nothing when nothing changed and the CPU was read", () => {
        expect(scaleEvents({ current: 3, decision: decided(3), range: RANGE, cpu: read(70) })).toEqual([]);
    });

    it("warns when Replicas wait for room, with what is missing", () => {
        expect(
            scaleEvents({
                current: 2,
                decision: decided(4),
                range: RANGE,
                cpu: read(140),
                result: { running: 3, waiting: "No Server has 0.5 CPU free." },
            }),
        ).toEqual([
            expect.objectContaining({ reason: "SCALED_UP" }),
            {
                reason: "SCALE_WAITING",
                message: "Autoscaling runs 3 Replicas of 4 until a Server has room: No Server has 0.5 CPU free.",
                warning: true,
            },
        ]);
    });

    it("warns of a missing CPU reading only once it lasted a minute", () => {
        const unread = { current: 3, decision: decided(3), range: RANGE, cpu: { unread: true as const } };
        expect(scaleEvents({ ...unread, unreadMs: UNREAD_WARNING_MS - 1 })).toEqual([]);
        expect(scaleEvents({ ...unread, unreadMs: UNREAD_WARNING_MS })).toEqual([
            {
                reason: "SCALE_UNREAD",
                message:
                    "Autoscaling keeps 3 Replicas: no CPU reading of the App's Replicas arrived from their Servers.",
                warning: true,
            },
        ]);
    });

    it("holds capacity after five minutes of missing CPU readings", () => {
        let history = startHistory(T0, 6);
        for (let tick = 1; tick <= 20; tick++)
            history = nextReplicas(history, { now: T0 + tick * AUTOSCALE_PERIOD_MS, current: 6, range: RANGE }).history;
        expect(
            nextReplicas(history, { now: T0 + 21 * AUTOSCALE_PERIOD_MS, current: 6, range: RANGE, recommended: 2 })
                .replicas,
        ).toBe(6);
    });
});
