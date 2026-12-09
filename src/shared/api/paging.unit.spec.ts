import * as z from "zod";
import { decodeCursor, encodeCursor, page, pageQuery } from "./paging";

const createdAt = new Date("2026-11-24T08:00:00.123Z");

describe("cursor paging", () => {
    it("round-trips a cursor through an opaque, URL-safe string", () => {
        const cursor = encodeCursor({ createdAt, id: "deployment-1" });
        expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
        expect(decodeCursor(cursor)).toEqual({ createdAt, id: "deployment-1" });
        const merged = encodeCursor({ createdAt, id: "run-1", kind: "backupRuns" });
        expect(decodeCursor(merged, ["backupRuns", "restoreRuns"])).toEqual({
            createdAt,
            id: "run-1",
            kind: "backupRuns",
        });
    });

    it("refuses a forged cursor: not base64url JSON, a bad date, no ID, or a kind the list does not have", () => {
        const forged = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
        expect(decodeCursor("not a cursor!")).toBeUndefined();
        expect(decodeCursor(Buffer.from("{oops").toString("base64url"))).toBeUndefined();
        expect(decodeCursor(forged({ createdAt: "yesterday", id: "x" }))).toBeUndefined();
        expect(decodeCursor(forged({ createdAt: createdAt.toISOString(), id: "" }))).toBeUndefined();
        expect(decodeCursor(forged({ createdAt: createdAt.toISOString(), id: "x", extra: 1 }))).toBeUndefined();
        expect(
            decodeCursor(forged({ createdAt: createdAt.toISOString(), id: "x", kind: "tables" }), ["backupRuns"]),
        ).toBeUndefined();
        // A list without kinds takes no cursor that names one.
        expect(decodeCursor(encodeCursor({ createdAt, id: "x", kind: "backupRuns" }))).toBeUndefined();
    });

    it("reads a page's query: a decoded cursor, a limit of 1 to 100 that defaults to 50, and typed filters", () => {
        const query = pageQuery({ status: z.enum(["RUNNING", "FAILED"]).optional() });
        const cursor = encodeCursor({ createdAt, id: "d-1" });
        expect(query.parse({ cursor, limit: "20", status: "FAILED" })).toEqual({
            cursor: { createdAt, id: "d-1" },
            limit: 20,
            status: "FAILED",
        });
        expect(query.parse({})).toEqual({ limit: 50 });
        for (const limit of ["0", "101", "2.5", "many"]) expect(query.safeParse({ limit }).success).toBe(false);
        expect(query.safeParse({ limit: "100" }).success).toBe(true);
        // A forged cursor fails the query, which the API answers with 422.
        expect(query.safeParse({ cursor: "forged" }).success).toBe(false);
    });

    it("describes a page as its items and the cursor of the next one", () => {
        const deployments = page(z.object({ id: z.string() }));
        expect(deployments.parse({ items: [{ id: "a" }], nextCursor: null })).toEqual({
            items: [{ id: "a" }],
            nextCursor: null,
        });
        expect(deployments.safeParse({ items: [{ id: "a" }] }).success).toBe(false);
    });
});
