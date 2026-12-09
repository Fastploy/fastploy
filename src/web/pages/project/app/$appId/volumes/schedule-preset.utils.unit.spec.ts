import { formatSchedule, parseSchedule } from "./schedule-preset.utils";

it.each([
    ["0 * * * *", { preset: "hourly" }],
    ["0 2 * * *", { preset: "daily", time: "02:00" }],
    ["30 14 * * *", { preset: "daily", time: "14:30" }],
    ["5 3 * * 0", { preset: "weekly", time: "03:05", weekday: 0 }],
    ["0 23 * * 6", { preset: "weekly", time: "23:00", weekday: 6 }],
])("reads %s as a preset", (cron, parts) => {
    expect(parseSchedule(cron)).toMatchObject(parts);
});

it.each([
    "30 * * * *",
    "*/15 * * * *",
    "0 */6 * * *",
    "0 3 1 * *",
    "0 3 * 1 *",
    "0 3 * * 1-5",
    "0 3 * * 7",
    "60 3 * * *",
    "0 24 * * *",
    "0 3 * *",
    "",
    "every day",
])("opens %s, which matches no preset, as Custom", (cron) => {
    expect(parseSchedule(cron).preset).toBe("custom");
});

it("writes each preset as cron and leaves Custom to the typed expression", () => {
    expect(formatSchedule({ preset: "hourly", time: "09:30", weekday: 2 })).toBe("0 * * * *");
    expect(formatSchedule({ preset: "daily", time: "02:05", weekday: 2 })).toBe("5 2 * * *");
    expect(formatSchedule({ preset: "weekly", time: "18:00", weekday: 0 })).toBe("0 18 * * 0");
    expect(formatSchedule({ preset: "custom", time: "02:00", weekday: 1 })).toBeUndefined();
});

it("round-trips every preset", () => {
    for (const cron of ["0 * * * *", "0 2 * * *", "45 7 * * 3"]) expect(formatSchedule(parseSchedule(cron))).toBe(cron);
});
