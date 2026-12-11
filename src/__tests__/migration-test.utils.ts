import { readFile } from "node:fs/promises";
import path from "node:path";

/** A migration's statements, so a spec runs them again on data written in the shape before it. */
export async function migrationStatements(migration: string) {
    const sql = await readFile(path.join(process.cwd(), "prisma/migrations", migration, "migration.sql"), "utf8");
    return sql
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("--"))
        .join("\n")
        .split(/;\s*$/m)
        .map((statement) => statement.trim())
        .filter(Boolean);
}
