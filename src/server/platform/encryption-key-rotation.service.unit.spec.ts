import { Prisma } from "@prisma/client";
import { CryptoUtils } from "../utils/crypto.utils";

/** A table of rows by physical position, as PostgreSQL's ctid orders them; a rewritten row moves to the end. */
type Row = { table: string; column: string; ctid: number; value: string | null };
const db = vi.hoisted(() => ({ rows: [] as Row[], next: 1 }));
const position = (ctid: string) => Number(ctid.match(/\(0,(\d+)\)/)?.[1]);
const query = (strings: TemplateStringsArray, values: unknown[]) => Prisma.sql(strings, ...values);
const inColumn = (sql: string) => (row: Row) => sql.includes(`"${row.table}"`) && sql.includes(`"${row.column}"`);

vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
                const { sql, values: parameters } = query(strings, values);
                if (sql.includes("bool_or(")) {
                    // One row: for each column of the table, whether any value holds a ciphertext.
                    const pattern = new RegExp(parameters[0] as string);
                    const found = db.rows.filter(
                        (row) =>
                            sql.includes(`FROM "${row.table}"`) && inColumn(sql)(row) && pattern.test(row.value ?? ""),
                    );
                    return [Object.fromEntries(found.map(({ column }) => [column, true]))];
                }
                const rows = db.rows.filter(inColumn(sql));
                if (sql.includes("count(*)")) {
                    const [embedded, whole] = parameters as string[];
                    const count = rows.filter(
                        ({ value }) => value && new RegExp(embedded).test(value) && !new RegExp(whole).test(value),
                    ).length;
                    return [{ count }];
                }
                const [after, pattern, limit] = parameters as [string, string, number];
                const matches = (value: string) => new RegExp(pattern).test(value) !== sql.includes("!~");
                return rows
                    .filter((row) => row.value !== null && row.ctid > position(after) && matches(row.value))
                    .sort((a, b) => a.ctid - b.ctid)
                    .slice(0, limit)
                    .map(({ ctid, value }) => ({ row: `(0,${ctid})`, value }));
            }),
            $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
                const { sql, values: parameters } = query(strings, values);
                const [replacement, ctid, value] = parameters as string[];
                const row = db.rows.find((item) => inColumn(sql)(item) && item.ctid === position(ctid));
                if (!row || row.value !== value) return 0;
                Object.assign(row, { value: replacement, ctid: db.next++ });
                return 1;
            }),
            $transaction: vi.fn((operations: Promise<number>[]) => Promise.all(operations)),
        },
    },
}));

import dataAccess from "@/server/adapters/db.client";
import encryptionKeyRotationService, { describeReports } from "./encryption-key-rotation.service";

function seed(table: string, column: string, value: string | null) {
    db.rows.push({ table, column, ctid: db.next++, value });
}

const valuesOf = (table: string, column: string) =>
    db.rows.filter((row) => row.table === table && row.column === column).map((row) => row.value);

describe("re-encrypting stored values after a key rotation", () => {
    beforeEach(() => {
        db.rows = [];
        db.next = 1;
        vi.stubEnv("FP_ENCRYPTION_KEY", "old-key");
    });
    afterEach(() => vi.unstubAllEnvs());

    const rotate = () => {
        vi.stubEnv("FP_ENCRYPTION_KEY", "new-key");
        vi.stubEnv("FP_ENCRYPTION_KEY_PREVIOUS", "old-key");
    };

    it("rewrites every value of the previous key in any column, and leaves the rest alone", async () => {
        for (let index = 0; index < 250; index++)
            seed("App", "encryptedGitToken", CryptoUtils.encrypt(`token-${index}`));
        seed("App", "encryptedGitToken", null);
        seed("App", "name", "v1: not a ciphertext");
        seed("NotificationWebhook", "encryptedUrl", CryptoUtils.encrypt("https://hooks.test/secret"));
        rotate();
        const current = CryptoUtils.encrypt("already-current");
        seed("NotificationWebhook", "encryptedUrl", current);

        const reports = await encryptionKeyRotationService.reencryptAll();

        expect(reports).toEqual([
            { table: "App", column: "encryptedGitToken", previous: 250, unreadable: 0, embedded: 0 },
            { table: "NotificationWebhook", column: "encryptedUrl", previous: 1, unreadable: 0, embedded: 0 },
        ]);
        vi.stubEnv("FP_ENCRYPTION_KEY_PREVIOUS", "");
        const tokens = valuesOf("App", "encryptedGitToken");
        expect(tokens.filter(Boolean).map((value) => CryptoUtils.decrypt(value ?? ""))).toEqual(
            Array.from({ length: 250 }, (_, index) => `token-${index}`),
        );
        expect(tokens).toContain(null);
        expect(valuesOf("App", "name")).toEqual(["v1: not a ciphertext"]);
        expect(
            valuesOf("NotificationWebhook", "encryptedUrl").map((value) => CryptoUtils.decrypt(value ?? "")),
        ).toEqual(["https://hooks.test/secret", "already-current"]);
        expect(valuesOf("NotificationWebhook", "encryptedUrl")).toContain(current);

        // A second pass finds nothing left to do.
        vi.stubEnv("FP_ENCRYPTION_KEY_PREVIOUS", "old-key");
        await expect(encryptionKeyRotationService.reencryptAll()).resolves.toEqual([]);
        expect(describeReports([], false)).toEqual({ text: "Every value reads with the current key.", ok: true });
    });

    it("only counts with check, and reports values neither key reads or ciphertext inside a larger value", async () => {
        seed("App", "encryptedGitToken", CryptoUtils.encrypt("token"));
        vi.stubEnv("FP_ENCRYPTION_KEY", "lost-key");
        seed("App", "encryptedDockerBuildArgs", CryptoUtils.encrypt("args"));
        seed("platform_audit_event", "metadata", JSON.stringify({ password: CryptoUtils.encrypt("nested") }));
        rotate();
        const before = valuesOf("App", "encryptedGitToken");

        const reports = await encryptionKeyRotationService.reencryptAll({ check: true });

        expect(valuesOf("App", "encryptedGitToken")).toEqual(before);
        expect(reports).toEqual([
            { table: "App", column: "encryptedDockerBuildArgs", previous: 0, unreadable: 1, embedded: 0 },
            { table: "App", column: "encryptedGitToken", previous: 1, unreadable: 0, embedded: 0 },
            { table: "platform_audit_event", column: "metadata", previous: 0, unreadable: 0, embedded: 1 },
        ]);
        expect(describeReports(reports, true)).toEqual({
            text: [
                "App.encryptedDockerBuildArgs: 1 neither key decrypts",
                "App.encryptedGitToken: 1 still under the previous key",
                "platform_audit_event.metadata: 1 with a ciphertext inside a larger value",
                "Not every value can be read with the current key alone.",
            ].join("\n"),
            ok: false,
        });
        // Rewritten values alone leave nothing that needs the previous key.
        expect(describeReports([reports[1]], false)).toEqual({
            text: "App.encryptedGitToken: 1 re-encrypted\nEvery value reads with the current key.",
            ok: true,
        });
    });

    it("reads each table once, and column by column only where a ciphertext is", async () => {
        const tables = new Set(
            Prisma.dmmf.datamodel.models
                .filter(({ fields }) =>
                    fields.some(({ kind, type }) => kind === "scalar" && /^(String|Json)$/.test(type)),
                )
                .map((model) => model.dbName ?? model.name),
        );
        seed("App", "name", "web");
        const queries = vi.mocked(dataAccess.client.$queryRaw);
        queries.mockClear();

        await expect(encryptionKeyRotationService.reencryptAll({ check: true })).resolves.toEqual([]);
        expect(queries).toHaveBeenCalledTimes(tables.size);

        seed("App", "encryptedGitToken", CryptoUtils.encrypt("token"));
        rotate();
        queries.mockClear();
        await expect(encryptionKeyRotationService.reencryptAll({ check: true })).resolves.toEqual([
            { table: "App", column: "encryptedGitToken", previous: 1, unreadable: 0, embedded: 0 },
        ]);
        // The tables, then the column's embedded count and its batches: one with the value, one past it.
        expect(queries).toHaveBeenCalledTimes(tables.size + 3);
    });

    it("encrypts health check headers and terminal recordings stored before they were encrypted", async () => {
        const headers = JSON.stringify([{ name: "Authorization", value: "Bearer probe-token" }]);
        const encrypted = CryptoUtils.encrypt("[]");
        seed("App", "encryptedHealthCheckHttpHeadersJson", headers);
        seed("App", "encryptedHealthCheckHttpHeadersJson", encrypted);
        seed("App", "encryptedHealthCheckHttpHeadersJson", null);
        seed("ServerTerminalSession", "encryptedRecording", "H4sIAAAAAAAAA8tIzcnJBwCGphA2BQAAAA==");

        await expect(encryptionKeyRotationService.encryptFormerPlaintext()).resolves.toBe(2);

        const stored = valuesOf("App", "encryptedHealthCheckHttpHeadersJson");
        expect(stored).toContain(encrypted);
        expect(stored).toContain(null);
        expect(stored.filter(Boolean).map((value) => CryptoUtils.decrypt(value ?? ""))).toEqual([headers, "[]"]);
        expect(CryptoUtils.decrypt(valuesOf("ServerTerminalSession", "encryptedRecording")[0] ?? "")).toBe(
            "H4sIAAAAAAAAA8tIzcnJBwCGphA2BQAAAA==",
        );
        await expect(encryptionKeyRotationService.encryptFormerPlaintext()).resolves.toBe(0);
    });
});
