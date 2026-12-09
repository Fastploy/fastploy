const FIELDS = [
    { name: "minute", min: 0, max: 59 },
    { name: "hour", min: 0, max: 23 },
    { name: "day of month", min: 1, max: 31 },
    { name: "month", min: 1, max: 12 },
    { name: "day of week", min: 0, max: 6 },
] as const;

/**
 * Why a schedule is not five cron fields the Agent's scheduler takes (agent/internal/runtime/schedule.go), or
 * undefined when it is. Five fields cannot run more than once a minute. Numbers only: the Agent rejects `7` for
 * Sunday and the `L`, `W` and `#` extensions other cron parsers take.
 */
export function cronScheduleError(schedule: string): string | undefined {
    const fields = schedule.trim().split(/\s+/);
    if (fields.length !== 5) return "Use five fields: minute, hour, day of month, month and day of week.";
    const invalid = FIELDS.find((field, index) => !validField(fields[index], field.min, field.max));
    return invalid && `The ${invalid.name} field takes ${invalid.min}–${invalid.max}, *, ranges, lists and steps.`;
}

function validField(field: string, min: number, max: number) {
    return field.split(",").every((part) => {
        const match = /^(?:\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
        if (!match) return false;
        const [, start, end = start, step] = match;
        if (step !== undefined && Number(step) < 1) return false;
        return start === undefined || (Number(start) >= min && Number(start) <= Number(end) && Number(end) <= max);
    });
}
