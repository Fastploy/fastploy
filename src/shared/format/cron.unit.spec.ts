import * as fc from "fast-check";
import { formatCron } from "./cron";
import { wallClock } from "./date";

const WINTER = Date.parse("2026-01-15T12:00:00Z");
const SUMMER = Date.parse("2026-07-15T12:00:00Z");

describe("formatCron in UTC", () => {
    it.each([
        ["0 2 * * *", "Every day at 02:00 UTC"],
        ["30 * * * *", "Every hour at :30"],
        ["5 */6 * * *", "Every 6 hours at :05"],
        ["0 3 * * 0", "Every Sunday at 03:00 UTC"],
        ["* * * * *", "Every minute"],
        ["*/1 * * * *", "Every minute"],
        ["*/15 * * * *", "Every 15 minutes"],
        ["  0  4 * * *  ", "Every day at 04:00 UTC"],
        ["0 3 1 * *", "0 3 1 * * (UTC)"],
        ["0 3 * * 1-5", "0 3 * * 1-5 (UTC)"],
        ["0 1-5 * * *", "0 1-5 * * * (UTC)"],
        ["0 * * * 1", "0 * * * 1 (UTC)"],
        ["1-5 * * * *", "1-5 * * * * (UTC)"],
        ["*/5 3 * * *", "*/5 3 * * * (UTC)"],
        ["0 0 * * * *", "0 0 * * * * (UTC)"],
    ])("reads %s as %s", (cron, words) => {
        expect(formatCron(cron)).toBe(words);
        expect(formatCron(cron, "UTC", WINTER)).toBe(words);
    });
});

describe("formatCron beside the local time", () => {
    it("adds the next run's time on the zone's clock, through daylight saving time", () => {
        expect(formatCron("0 2 * * *", "Europe/Berlin", WINTER)).toBe("Every day at 02:00 UTC (03:00 GMT+1)");
        expect(formatCron("0 2 * * *", "Europe/Berlin", SUMMER)).toBe("Every day at 02:00 UTC (04:00 GMT+2)");
        expect(formatCron("0 2 * * *", "America/Los_Angeles", WINTER)).toBe("Every day at 02:00 UTC (18:00 PST)");
        expect(formatCron("0 2 * * *", "America/Los_Angeles", SUMMER)).toBe("Every day at 02:00 UTC (19:00 PDT)");
    });

    it("uses the run after a daylight saving change once the change has happened", () => {
        // Berlin moves to summer time at 01:00 UTC on 29 March 2026; the 02:00 UTC run that day is already in it.
        const beforeChange = Date.parse("2026-03-29T00:30:00Z");
        expect(formatCron("0 2 * * *", "Europe/Berlin", beforeChange)).toBe("Every day at 02:00 UTC (04:00 GMT+2)");
        const dayBefore = Date.parse("2026-03-28T00:30:00Z");
        expect(formatCron("0 2 * * *", "Europe/Berlin", dayBefore)).toBe("Every day at 02:00 UTC (03:00 GMT+1)");
    });

    it("names the local weekday when the run falls on another day there", () => {
        expect(formatCron("30 23 * * 1", "Europe/Berlin", WINTER)).toBe(
            "Every Monday at 23:30 UTC (Tuesday 00:30 GMT+1)",
        );
        expect(formatCron("0 3 * * 0", "America/Los_Angeles", WINTER)).toBe(
            "Every Sunday at 03:00 UTC (Saturday 19:00 PST)",
        );
        expect(formatCron("0 12 * * 3", "Europe/Berlin", SUMMER)).toBe("Every Wednesday at 12:00 UTC (14:00 GMT+2)");
    });

    it("leaves schedules that don't run at a fixed time of day as they are", () => {
        expect(formatCron("*/15 * * * *", "Europe/Berlin", WINTER)).toBe("Every 15 minutes");
        expect(formatCron("5 */6 * * *", "America/Los_Angeles", WINTER)).toBe("Every 6 hours at :05");
        expect(formatCron("0 3 1 * *", "Europe/Berlin", WINTER)).toBe("0 3 1 * * (UTC)");
    });
});

describe("formatCron for any schedule", () => {
    const ZONES = ["UTC", "Europe/Berlin", "America/Los_Angeles", "Asia/Kolkata", "Australia/Lord_Howe"];
    const moment = fc.integer({ min: Date.parse("2020-01-01T00:00:00Z"), max: Date.parse("2035-12-31T00:00:00Z") });

    it("says the UTC time first, and beside it the zone's clock at a run that is still to come", async () => {
        await fc.assert(
            fc.property(
                fc.integer({ min: 0, max: 23 }),
                fc.integer({ min: 0, max: 59 }),
                fc.option(fc.integer({ min: 0, max: 6 }), { nil: undefined }),
                fc.constantFrom(...ZONES),
                moment,
                (hour, minute, weekday, zone, now) => {
                    const pad = (value: number) => String(value).padStart(2, "0");
                    const words = formatCron(`${minute} ${hour} * * ${weekday ?? "*"}`, zone, now);
                    expect(words).toContain(`at ${pad(hour)}:${pad(minute)} UTC`);
                    if (zone === "UTC") {
                        expect(words).not.toContain("(");
                        return;
                    }
                    const local = /\((?:\w+day )?(\d\d):(\d\d) [^)]+\)$/.exec(words);
                    expect(local).not.toBeNull();
                    // Some run within the coming week shows exactly that time on the zone's clock.
                    const runs = Array.from({ length: 8 }, (_, day) => {
                        const date = new Date(now + day * 86_400_000);
                        return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), hour, minute);
                    }).filter((run) => run > now && (weekday === undefined || new Date(run).getUTCDay() === weekday));
                    const clock = wallClock(runs[0], zone);
                    expect([pad(clock.hour), pad(clock.minute)]).toEqual([local?.[1], local?.[2]]);
                },
            ),
        );
    });

    it("never throws, and never says nothing", async () => {
        await fc.assert(
            fc.property(fc.string(), fc.constantFrom(...ZONES), moment, (expression, zone, now) => {
                expect(formatCron(expression, zone, now).length).toBeGreaterThan(0);
            }),
        );
    });
});
