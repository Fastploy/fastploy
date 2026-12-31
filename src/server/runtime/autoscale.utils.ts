/** Also the period the scale-up and scale-down rates count over. */
export const AUTOSCALE_PERIOD_MS = 15_000;
/** A utilisation within this share of the target changes nothing. */
const TOLERANCE = 0.1;
/** Scale-down follows the highest recommendation of this window, so a short dip never removes Replicas. */
export const SCALE_DOWN_WINDOW_MS = 300_000;
const SCALE_UP_REPLICAS = 4;
const SCALE_UP_PERCENT = 100;

export type AutoscaleRange = { min: number; max: number; cpuPercent: number };

export type AutoscaleReplica = {
    /** Ready for the whole reading, so its CPU is its share of the App's work. */
    available: boolean;
    /** Undefined when its Server's reading did not arrive or cannot be compared. */
    cpuCores?: number;
};

type CpuReading = {
    current: number;
    reservationCores: number;
    cpuPercent: number;
    replicas: AutoscaleReplica[];
};

export type CpuRecommendation = { replicas: number; utilization: number } | { unread: true };

const within = (ratio: number) => Math.abs(1 - ratio) <= TOLERANCE;

/** 1 is the target, 2 twice it. */
function usageRatio(values: number[], reservationCores: number, cpuPercent: number) {
    const used = values.reduce((sum, value) => sum + value, 0);
    return used / (reservationCores * values.length) / (cpuPercent / 100);
}

/**
 * On a scale-down a missing reading counts as the whole reservation, or the target when higher; on a scale-up a missing
 * or unavailable reading counts as idle.
 */
function withAssumed(
    values: number[],
    ratio: number,
    counts: { missing: number; unready: number },
    reading: CpuReading,
) {
    const assumed = [...values];
    const whole = (reading.reservationCores * Math.max(100, reading.cpuPercent)) / 100;
    if (ratio < 1) assumed.push(...Array<number>(counts.missing).fill(whole));
    if (ratio > 1) assumed.push(...Array<number>(counts.missing + counts.unready).fill(0));
    return assumed;
}

const sameWay = (ratio: number, wanted: number, current: number) =>
    !((ratio < 1 && wanted > current) || (ratio > 1 && wanted < current));

/** When counting missing readings would turn the direction around or land within the tolerance, the count stays. */
export function recommendFromCpu(reading: CpuReading): CpuRecommendation {
    const { current, reservationCores, cpuPercent, replicas } = reading;
    const read = replicas.filter(({ available, cpuCores }) => available && cpuCores !== undefined);
    if (read.length === 0 || reservationCores <= 0) return { unread: true };
    const values = read.map(({ cpuCores }) => cpuCores ?? 0);
    const ratio = usageRatio(values, reservationCores, cpuPercent);
    const utilization = Math.round(ratio * cpuPercent);
    const missing = replicas.filter(({ available, cpuCores }) => available && cpuCores === undefined).length;
    const unready = ratio > 1 ? replicas.filter(({ available }) => !available).length : 0;
    if (missing === 0 && unready === 0)
        return { replicas: within(ratio) ? current : Math.ceil(ratio * read.length), utilization };
    const assumed = withAssumed(values, ratio, { missing, unready }, reading);
    const corrected = usageRatio(assumed, reservationCores, cpuPercent);
    const wanted = Math.ceil(corrected * assumed.length);
    const turns = (ratio - 1) * (corrected - 1) < 0;
    if (within(corrected) || turns || !sameWay(corrected, wanted, current)) return { replicas: current, utilization };
    return { replicas: wanted, utilization };
}

export type AutoscaleHistory = {
    recommendations: { at: number; replicas: number }[];
    changes: { at: number; delta: number }[];
};

/** It recommends what runs now, so the App scales down only after a whole window of readings asking for fewer. */
export function startHistory(now: number, current: number): AutoscaleHistory {
    return { recommendations: [{ at: now, replicas: current }], changes: [] };
}

type ScaleLimit = "RANGE" | "RATE" | "STABILIZED";

export type ScaleDecision = { replicas: number; history: AutoscaleHistory; limit?: ScaleLimit };

function changedInPeriod(history: AutoscaleHistory, now: number) {
    const recent = history.changes.filter(({ at }) => at > now - AUTOSCALE_PERIOD_MS);
    const added = recent.filter(({ delta }) => delta > 0).reduce((sum, { delta }) => sum + delta, 0);
    const removed = recent.filter(({ delta }) => delta < 0).reduce((sum, { delta }) => sum - delta, 0);
    return added - removed;
}

/** Four more or double what the period started with. */
function scaleUpLimit(current: number, history: AutoscaleHistory, now: number) {
    const periodStart = current - changedInPeriod(history, now);
    return Math.max(current, periodStart + SCALE_UP_REPLICAS, Math.ceil(periodStart * (1 + SCALE_UP_PERCENT / 100)));
}

/** Up to the newest recommendation at once, down to the highest one of the window. */
function stabilize(desired: number, current: number, history: AutoscaleHistory, now: number) {
    const window = history.recommendations.filter(({ at }) => at > now - SCALE_DOWN_WINDOW_MS);
    const highest = Math.max(desired, ...window.map(({ replicas }) => replicas));
    return Math.min(Math.max(current, desired), highest);
}

function remember(history: AutoscaleHistory, now: number, recommended: number, delta: number): AutoscaleHistory {
    return {
        recommendations: [
            ...history.recommendations.filter(({ at }) => at > now - SCALE_DOWN_WINDOW_MS),
            { at: now, replicas: recommended },
        ],
        changes: [
            ...history.changes.filter(({ at }) => at > now - AUTOSCALE_PERIOD_MS),
            ...(delta === 0 ? [] : [{ at: now, delta }]),
        ],
    };
}

/** Outside its range it moves to the nearest bound at once; without a recommendation it stays. */
export function nextReplicas(
    history: AutoscaleHistory,
    { now, current, range, recommended }: { now: number; current: number; range: AutoscaleRange; recommended?: number },
): ScaleDecision {
    const bounded = Math.min(range.max, Math.max(range.min, current));
    if (bounded !== current)
        return { replicas: bounded, history: remember(history, now, bounded, bounded - current), limit: "RANGE" };
    if (recommended === undefined) return { replicas: current, history };
    // Allow a missed tick and scheduling jitter. A longer gap breaks the evidence for scaling in.
    const last = history.recommendations.at(-1);
    if (last && now - last.at > 2.5 * AUTOSCALE_PERIOD_MS) history = remember(history, now, current, 0);
    const stable = stabilize(recommended, current, history, now);
    const ceiling = Math.min(range.max, scaleUpLimit(current, history, now));
    const replicas = Math.min(ceiling, Math.max(range.min, stable));
    const limit = limitOf(recommended, stable, replicas, range);
    return { replicas, history: remember(history, now, recommended, replicas - current), limit };
}

/** A bound of the range only when the count is at the bound the recommendation passed. */
function limitOf(recommended: number, stable: number, replicas: number, range: AutoscaleRange): ScaleLimit | undefined {
    if ((recommended > range.max && replicas === range.max) || (recommended < range.min && replicas === range.min))
        return "RANGE";
    if (stable > recommended) return "STABILIZED";
    if (replicas < stable) return "RATE";
    return undefined;
}

export const UNREAD_WARNING_MS = 60_000;

export type ScaleEvent = { reason: string; message: string; warning: boolean };

const replicaCount = (count: number) => (count === 1 ? "1 Replica" : `${count} Replicas`);

function changeWords(current: number, decision: ScaleDecision, range: AutoscaleRange, cpu: CpuRecommendation) {
    const change = `${current} → ${replicaCount(decision.replicas)}`;
    if ("unread" in cpu) return `${change}: the App runs between ${range.min} and ${range.max} Replicas.`;
    if (decision.replicas > current) {
        const limit =
            decision.limit === "RATE"
                ? " Autoscaling adds at most 4 Replicas, or doubles them, every 15 seconds."
                : decision.limit === "RANGE"
                  ? ` ${range.max} is the most it runs.`
                  : "";
        return `${change}: CPU use was ${cpu.utilization}% of the CPU reserved, above the ${range.cpuPercent}% target.${limit}`;
    }
    const floor = decision.limit === "RANGE" ? ` ${range.min} is the fewest it runs.` : "";
    return `${change}: CPU use stayed below the ${range.cpuPercent}% target for 5 minutes and is ${cpu.utilization}% of the CPU reserved now.${floor}`;
}

export function scaleEvents({
    current,
    decision,
    range,
    cpu,
    unreadMs = 0,
    result,
}: {
    current: number;
    decision: ScaleDecision;
    range: AutoscaleRange;
    cpu: CpuRecommendation;
    unreadMs?: number;
    result?: { running: number; waiting: string | undefined };
}): ScaleEvent[] {
    const events: ScaleEvent[] = [];
    if (decision.replicas !== current)
        events.push({
            reason: decision.replicas > current ? "SCALED_UP" : "SCALED_DOWN",
            message: changeWords(current, decision, range, cpu),
            warning: false,
        });
    if (result?.waiting)
        events.push({
            reason: "SCALE_WAITING",
            message: `Autoscaling runs ${replicaCount(result.running)} of ${decision.replicas} until a Server has room: ${result.waiting}`,
            warning: true,
        });
    else if ("unread" in cpu && unreadMs >= UNREAD_WARNING_MS)
        events.push({
            reason: "SCALE_UNREAD",
            message: `Autoscaling keeps ${replicaCount(decision.replicas)}: no CPU reading of the App's Replicas arrived from their Servers.`,
            warning: true,
        });
    return events;
}
