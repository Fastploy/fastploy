import { Prisma } from "@prisma/client";
import dataAccess from "../adapters/db.client";
import { CIPHERTEXT_PATTERN, CryptoUtils } from "../utils/crypto.utils";

/** Deployment snapshots, the largest, are tens of kilobytes each. */
const BATCH_SIZE = 200;
/** A ciphertext anywhere inside a value, such as a string in a JSON document. */
const EMBEDDED_CIPHERTEXT = "v1:[A-Za-z0-9+/]{16}:[A-Za-z0-9+/]{22}==:";

type Column = { table: string; column: string };

/** Columns that held plaintext before secrets were encrypted at rest. */
const FORMERLY_PLAINTEXT: Column[] = [
    { table: "App", column: "encryptedHealthCheckHttpHeadersJson" },
    { table: "ServerTerminalSession", column: "encryptedRecording" },
];

/** Only columns where a pass found something are reported. */
type ColumnReport = Column & {
    /** With `check`, only counted. */
    previous: number;
    /** Values neither key decrypts. */
    unreadable: number;
    /** Rows with a ciphertext inside a larger value, which this pass cannot rewrite. */
    embedded: number;
};

export function describeReports(reports: ColumnReport[], check: boolean) {
    const lines = reports.map(({ table, column, previous, unreadable, embedded }) =>
        [
            `${table}.${column}:`,
            previous && `${previous} ${check ? "still under the previous key" : "re-encrypted"}`,
            unreadable && `${unreadable} neither key decrypts`,
            embedded && `${embedded} with a ciphertext inside a larger value`,
        ]
            .filter(Boolean)
            .join(" "),
    );
    const blocking = reports.some(
        ({ previous, unreadable, embedded }) => unreadable || embedded || (check && previous),
    );
    lines.push(
        blocking
            ? "Not every value can be read with the current key alone."
            : "Every value reads with the current key.",
    );
    return { text: lines.join("\n"), ok: !blocking };
}

/** Read from the schema compiled into the Prisma client, so a new column is included without a list to update. */
const TEXT_COLUMNS: Column[] = Prisma.dmmf.datamodel.models
    .flatMap((model) =>
        model.fields
            .filter(({ kind, type }) => kind === "scalar" && (type === "String" || type === "Json"))
            .map((field) => ({ table: model.dbName ?? model.name, column: field.dbName ?? field.name })),
    )
    .sort((a, b) => (`${a.table}.${a.column}` < `${b.table}.${b.column}` ? -1 : 1));

// Names come only from TEXT_COLUMNS and FORMERLY_PLAINTEXT, Fastploy's own schema compiled into the client, never from data
const identifier = (name: string) => Prisma.raw(`"${name}"`);

/**
 * Finds values by their format in every column rather than in a list, so a new one cannot be missed. Each batch commits
 * on its own and current-key values are left alone, so a stopped pass resumes when run again. A value someone changes
 * meanwhile is skipped: the application writes it with the current key.
 */
class EncryptionKeyRotationService {
    /** With `check`, only counts what a pass would rewrite. */
    async reencryptAll({ check = false } = {}): Promise<ColumnReport[]> {
        const reports: ColumnReport[] = [];
        for (const column of await this.columnsWithCiphertext()) {
            // One column at a time caps the pass at one batch transaction against the database production serves from
            const report = { ...column, ...(await this.reencryptColumn(column, check)) };
            if (report.previous || report.unreadable || report.embedded) reports.push(report);
        }
        return reports;
    }

    /**
     * One scan of each table: probing each column on its own scanned a table twice per text column, over 1,300 queries
     * per pass.
     */
    private async columnsWithCiphertext(): Promise<Column[]> {
        const found = new Set<string>();
        for (const [table, columns] of Map.groupBy(TEXT_COLUMNS, (column) => column.table)) {
            const probes = columns.map(
                ({ column }) =>
                    Prisma.sql`bool_or(${identifier(column)}::text ~ ${EMBEDDED_CIPHERTEXT}) AS ${identifier(column)}`,
            );
            // One table at a time keeps the pass to one scan against the database production serves from
            const [row] = await dataAccess.client.$queryRaw<Record<string, boolean | null>[]>`
                SELECT ${Prisma.join(probes)} FROM ${identifier(table)}`;
            for (const { column } of columns) if (row?.[column]) found.add(`${table}.${column}`);
        }
        return TEXT_COLUMNS.filter(({ table, column }) => found.has(`${table}.${column}`));
    }

    private async reencryptColumn(column: Column, check: boolean) {
        const counts = { previous: 0, unreadable: 0, embedded: await this.countEmbedded(column) };
        await this.rewriteColumn(column, true, (value) => {
            const replacement = this.replacement(value, counts);
            return check ? undefined : replacement;
        });
        return counts;
    }

    /**
     * SQL cannot encrypt, so values that predate encryption at rest are encrypted here at startup, before anything
     * reads these columns. Returns how many it encrypted.
     */
    async encryptFormerPlaintext() {
        let encrypted = 0;
        for (const column of FORMERLY_PLAINTEXT) {
            // One column at a time caps the pass at one batch transaction, as in reencryptAll
            await this.rewriteColumn(column, false, (value) => {
                encrypted++;
                return CryptoUtils.encrypt(value);
            });
        }
        if (encrypted > 0) console.log(`Encrypted ${encrypted} stored values that were plaintext.`);
        return encrypted;
    }

    /** Rows go by their physical position: a rewritten row moves, and is read once more and skipped. */
    private async rewriteColumn(column: Column, ciphertext: boolean, rewrite: (value: string) => string | undefined) {
        let after = "(0,0)";
        for (;;) {
            const rows = await this.readBatch(column, after, ciphertext);
            if (rows.length === 0) return;
            after = rows[rows.length - 1].row;
            const updates = rows.flatMap(({ row, value }) => {
                const replacement = rewrite(value);
                return replacement ? [this.update(column, row, value, replacement)] : [];
            });
            if (updates.length > 0) await dataAccess.client.$transaction(updates);
        }
    }

    private replacement(value: string, counts: { previous: number; unreadable: number }) {
        try {
            const replacement = CryptoUtils.reencrypt(value);
            if (replacement) counts.previous++;
            return replacement;
        } catch {
            counts.unreadable++;
            return undefined;
        }
    }

    private readBatch({ table, column }: Column, after: string, ciphertext: boolean) {
        const value = Prisma.sql`${identifier(column)}::text`;
        const matches = Prisma.raw(ciphertext ? "~" : "!~");
        return dataAccess.client.$queryRaw<{ row: string; value: string }[]>`
            SELECT ctid::text AS row, ${value} AS value FROM ${identifier(table)}
            WHERE ctid > ${after}::tid AND ${value} ${matches} ${CIPHERTEXT_PATTERN}
            ORDER BY ctid LIMIT ${BATCH_SIZE}`;
    }

    /** Only while the row still holds the value that was read; otherwise the application rewrote it. */
    private update({ table, column }: Column, row: string, value: string, replacement: string) {
        return dataAccess.client.$executeRaw`
            UPDATE ${identifier(table)} SET ${identifier(column)} = ${replacement}
            WHERE ctid = ${row}::tid AND ${identifier(column)} = ${value}`;
    }

    private async countEmbedded({ table, column }: Column) {
        const value = Prisma.sql`${identifier(column)}::text`;
        const [{ count }] = await dataAccess.client.$queryRaw<{ count: number }[]>`
            SELECT count(*)::int AS count FROM ${identifier(table)}
            WHERE ${value} ~ ${EMBEDDED_CIPHERTEXT} AND NOT ${value} ~ ${CIPHERTEXT_PATTERN}`;
        return count;
    }
}

const encryptionKeyRotationService = new EncryptionKeyRotationService();
export default encryptionKeyRotationService;
