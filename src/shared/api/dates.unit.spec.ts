import * as z from "zod";
import { mapDateSchemaToStringDate, reviveDates } from "./dates";

describe("dates", () => {
    describe("mapDateSchemaToStringDate", () => {
        it("maps nested date response fields to schemas that accept serialized strings", () => {
            const responseSchema = mapDateSchemaToStringDate(
                z.object({
                    createdAt: z.date(),
                    nested: z.object({
                        updatedAt: z.date().nullable().optional(),
                    }),
                    items: z.array(
                        z.object({
                            startedAt: z.date(),
                        }),
                    ),
                }),
            );

            const parsed = responseSchema.parse({
                createdAt: "2024-01-01T00:00:00.000Z",
                nested: {
                    updatedAt: "2024-01-02T00:00:00.000Z",
                },
                items: [
                    {
                        startedAt: "2024-01-03T00:00:00.000Z",
                    },
                ],
            }) as {
                createdAt: Date;
                nested: { updatedAt?: Date | null };
                items: Array<{ startedAt: Date }>;
            };

            expect(parsed.createdAt).toBeInstanceOf(Date);
            expect(parsed.nested.updatedAt).toBeInstanceOf(Date);
            expect(parsed.items[0]?.startedAt).toBeInstanceOf(Date);
        });

        it("keeps nullable and optional date fields valid", () => {
            const responseSchema = mapDateSchemaToStringDate(
                z.object({
                    deletedAt: z.date().nullable().optional(),
                }),
            );

            expect(responseSchema.parse({ deletedAt: null })).toEqual({ deletedAt: null });
            expect(responseSchema.parse({})).toEqual({});
        });
    });

    it("preserves object unknown-key policies while mapping typed catchall dates", () => {
        const date = "2024-01-01T00:00:00.000Z";
        const input = { createdAt: date, extra: date };
        const base = z.object({ createdAt: z.date() });
        expect(mapDateSchemaToStringDate(base).parse(input)).toEqual({ createdAt: new Date(date) });
        expect(mapDateSchemaToStringDate(base.strict()).safeParse(input).success).toBe(false);
        expect(mapDateSchemaToStringDate(base.passthrough()).parse(input)).toEqual({
            createdAt: new Date(date),
            extra: date,
        });
        expect(mapDateSchemaToStringDate(base.catchall(z.date())).parse(input)).toEqual({
            createdAt: new Date(date),
            extra: new Date(date),
        });
    });

    it("maps dates inside unions, tuple rest elements and records without changing alternatives", () => {
        const date = "2024-01-01T00:00:00.000Z";
        const schema = z.object({
            choice: z.union([z.literal("pending"), z.date()]),
            tuple: z.tuple([z.date()]).rest(z.date()),
            record: z.record(z.string(), z.date()),
        });
        expect(
            mapDateSchemaToStringDate(schema).parse({
                choice: "pending",
                tuple: [date, date],
                record: { event: date },
            }),
        ).toEqual({ choice: "pending", tuple: [new Date(date), new Date(date)], record: { event: new Date(date) } });
        expect(mapDateSchemaToStringDate(schema.shape.choice).parse(date)).toEqual(new Date(date));
        expect(mapDateSchemaToStringDate(z.tuple([])).parse([])).toEqual([]);
    });

    it("retains defaults and defers recursive lazy schema traversal", () => {
        type Node = { createdAt: Date; next?: Node };
        const defaultDate = new Date("2024-01-01T00:00:00.000Z");
        const node: z.ZodType<Node> = z.lazy(() =>
            z.object({ createdAt: z.date().default(defaultDate), next: node.optional() }),
        );
        expect(mapDateSchemaToStringDate(node).parse({ next: { createdAt: defaultDate.toISOString() } })).toEqual({
            createdAt: defaultDate,
            next: { createdAt: defaultDate },
        });
    });
    it("maps a recursive lazy property back to its owning object schema", () => {
        type Node = { createdAt: Date; next?: Node };
        const date = new Date("2024-01-01T00:00:00.000Z");
        const node: z.ZodType<Node> = z.object({ createdAt: z.date(), next: z.lazy(() => node).optional() });
        expect(
            mapDateSchemaToStringDate(node).parse({
                createdAt: date.toISOString(),
                next: { createdAt: date.toISOString() },
            }),
        ).toEqual({ createdAt: date, next: { createdAt: date } });
    });

    describe("reviveDates", () => {
        const at = "2026-11-24T08:00:00.000Z";
        const date = new Date(at);

        it("turns the strings at date positions into dates and keeps every other value as it came", () => {
            const schema = z.object({
                createdAt: z.date(),
                status: z.enum(["DONE"]),
                finishedAt: z.date().nullable().optional(),
                retriedAt: z.date().default(() => new Date()),
                items: z.array(z.object({ at: z.date() })),
                byName: z.record(z.string(), z.date()),
                pair: z.tuple([z.string(), z.date()]),
                later: z.lazy(() => z.object({ at: z.date() })),
                piped: z.string().pipe(z.string()),
            });

            expect(
                reviveDates(schema, {
                    createdAt: at,
                    status: "QUEUED",
                    finishedAt: null,
                    retriedAt: undefined,
                    items: [{ at, extra: 1 }],
                    byName: { web: at },
                    pair: [at, at],
                    later: { at },
                    piped: at,
                    added: at,
                }),
            ).toEqual({
                createdAt: date,
                status: "QUEUED",
                finishedAt: null,
                retriedAt: undefined,
                items: [{ at: date, extra: 1 }],
                byName: { web: date },
                pair: [at, date],
                later: { at: date },
                piped: at,
                added: at,
            });
        });

        it("keeps a value whose shape differs from the schema's, and a string that is no date", () => {
            const schema = z.object({ at: z.date(), items: z.array(z.date()), nested: z.object({ at: z.date() }) });

            expect(reviveDates(schema, { at: "soon", items: "none", nested: [at] })).toEqual({
                at: "soon",
                items: "none",
                nested: [at],
            });
            expect(reviveDates(schema, null)).toBeNull();
        });

        it("revives a union through the option the value matches, or through its first option", () => {
            const schema = z.union([
                z.object({ kind: z.literal("run"), startedAt: z.date() }),
                z.object({ kind: z.literal("job"), nextRunAt: z.date() }),
            ]);

            expect(reviveDates(schema, { kind: "job", nextRunAt: at })).toEqual({ kind: "job", nextRunAt: date });
            expect(reviveDates(schema, { kind: "build", startedAt: at })).toEqual({ kind: "build", startedAt: date });
        });
    });
});
