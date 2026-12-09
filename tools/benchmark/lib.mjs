// What every benchmark shares: summary statistics, and judging and printing measurements against goals.

/** The value below which `share` of the values fall; median at 0.5. */
export function percentile(values, share) {
    if (values.length === 0) return null;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))];
}

/** Each goal with the measured value and whether it was met; a goal with nothing measured is not met. */
export function judge(goals, metrics) {
    return goals.map((goal) => {
        const value = metrics[goal.metric] ?? null;
        const met = value !== null && (goal.lowerIsBetter === false ? value >= goal.target : value <= goal.target);
        return { ...goal, value, met };
    });
}

const round = (value) => (value === null ? "none" : String(Math.round(value * 100) / 100));

export function report(title, verdicts, details) {
    const lines = [title, ""];
    for (const { label, value, target, unit, met, lowerIsBetter } of verdicts) {
        const goal = `${lowerIsBetter === false ? "≥" : "≤"} ${target} ${unit}`;
        lines.push(
            `${met ? "ok  " : "MISS"}  ${label.padEnd(44)} ${`${round(value)} ${unit}`.padEnd(14)} goal ${goal}`,
        );
    }
    if (details.length > 0) lines.push("", ...details);
    return lines.join("\n");
}
