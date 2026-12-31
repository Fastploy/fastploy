import * as fc from "fast-check";
import { cronScheduleError, nextJobRun } from "./cron-schedule.utils";

describe("cronScheduleError", () => {
    it.each(["* * * * *", "*/5 * * * *", "0 3 * * 1-5", "0,30 8-18/2 1,15 1-12 0", "5/15 * * * *", "59 23 31 12 6"])(
        "accepts %s",
        (schedule) => {
            expect(cronScheduleError(schedule)).toBeUndefined();
        },
    );

    it.each([
        ["", "Use five fields"],
        ["0 0 * * * *", "Use five fields"],
        ["@daily", "Use five fields"],
        ["60 * * * *", "The minute field takes 0–59"],
        ["0 24 * * *", "The hour field takes 0–23"],
        ["0 0 0 * *", "The day of month field takes 1–31"],
        ["0 0 * 13 *", "The month field takes 1–12"],
        ["0 0 * * 7", "The day of week field takes 0–6"],
        ["0 0 31 2 *", "Choose a schedule"],
        ["0 0 * * MON", "The day of week field"],
        ["0 0 L * *", "The day of month field"],
        ["*/0 * * * *", "The minute field"],
        ["5-1 * * * *", "The minute field"],
        ["0 0 * * 1#2", "The day of week field"],
    ])("rejects %j", (schedule, message) => {
        expect(cronScheduleError(schedule)).toContain(message);
    });
});

describe("properties", () => {
    const RANGES = [
        [0, 59],
        [0, 23],
        [1, 31],
        [1, 12],
        [0, 6],
    ] as const;
    /** One part of a field: `*`, a number or a range, inside or outside the field's bounds, with an optional step. */
    function part(min: number, max: number) {
        const value = fc.integer({ min: Math.max(0, min - 2), max: max + 2 });
        const base = fc.oneof(
            fc.constant("*"),
            value.map(String),
            fc.tuple(value, value).map(([start, end]) => `${start}-${end}`),
        );
        return fc
            .tuple(base, fc.option(fc.integer({ min: 0, max: 70 })))
            .map(([text, step]) => (step === null ? text : `${text}/${step}`));
    }
    function validPart(text: string, min: number, max: number) {
        const [range, step] = text.split("/");
        if (step !== undefined && Number(step) < 1) return false;
        if (range === "*") return true;
        const [start, end = start] = range.split("-").map(Number);
        return min <= start && start <= end && end <= max;
    }
    const schedule = fc.tuple(
        ...RANGES.map(([min, max]) => fc.array(part(min, max), { minLength: 1, maxLength: 3 })),
    ) as fc.Arbitrary<string[][]>;

    it("accepts only in-range fields with a reachable date", async () => {
        await fc.assert(
            fc.property(schedule, (fields) => {
                const valid = fields.every((parts, index) =>
                    parts.every((text) => validPart(text, RANGES[index][0], RANGES[index][1])),
                );
                const error = cronScheduleError(` ${fields.map((parts) => parts.join(",")).join("  ")} `);
                if (valid)
                    expect([undefined, "Choose a schedule that runs within the next five years."]).toContain(error);
                else expect(error).toContain("field takes");
            }),
        );
    });

    it("names a problem and never throws on any text", async () => {
        await fc.assert(
            fc.property(fc.string(), (text) => {
                const error = cronScheduleError(text);
                expect(error === undefined || error.length > 0).toBe(true);
            }),
        );
    });
});

describe("the Agent's UTC calendar", () => {
    it.each([
        ["0 0 */2 * 1", "2027-01-11T00:00:00.000Z"],
        ["0 0 31 2 1", "2027-02-01T00:00:00.000Z"],
        ["0 0 29 2 *", "2028-02-29T00:00:00.000Z"],
        ["0 0 31 2 *", undefined],
        ["5/15 10 * * *", "2026-12-30T10:20:00.000Z"],
        ["30,10 12-18/2 * * *", "2026-12-30T12:10:00.000Z"],
    ])("matches %s", (schedule, expected) => {
        expect(nextJobRun(schedule, new Date("2026-12-30T10:05:40Z"))?.toISOString()).toEqual(expected);
    });
});
