export type DatabaseSpace = { dataBytes: number; logBytes: number };

type Layout = {
    /** How deep below the Volume the parts lie, and whether some are files rather than folders. */
    depth: number;
    files: boolean;
    /** Names of the parts; what is neither is a few settings files. */
    data: RegExp;
    logs: RegExp;
};

/** InnoDB's redo, undo, doublewrite and temporary files, Aria's log, and the binary log. */
const SQL_LOGS =
    /^(ib_logfile\d+|#innodb_redo|undo_?\d+|#ib_.+\.dblwr|ib_buffer_pool|ibtmp\d+|#innodb_temp|aria_log.*|tc\.log|(binlog|.+-bin)\.\w+)$/;
const SQL: Layout = { depth: 1, files: true, data: /./, logs: SQL_LOGS };

const LAYOUTS: Record<string, Layout> = {
    // PostgreSQL's folder is the Volume's own, or `<major>/docker` in it.
    POSTGRES: { depth: 3, files: false, data: /^(base|global|pg_tblspc)$/, logs: /^pg_wal$/ },
    MYSQL: SQL,
    MARIADB: SQL,
    MONGODB: { depth: 1, files: true, data: /./, logs: /^(journal|diagnostic\.data)$/ },
};

/** Undefined for an engine whose files are its data alone. A file deleted while it is counted is no failure. */
export function databaseSpaceCommand(appType: string, volumePath: string) {
    const layout = LAYOUTS[appType];
    if (!layout) return undefined;
    const count = `du -${layout.files ? "a" : ""}k -d ${layout.depth} . 2>/dev/null; true`;
    return ["sh", "-c", `cd "$1" && { ${count}; }`, "du", volumePath];
}

/** From what `databaseSpaceCommand` printed: a size in KiB and a path a line. */
export function databaseSpaceOf(appType: string, output: string): DatabaseSpace | null {
    const layout = LAYOUTS[appType];
    if (!layout) return null;
    const space = { dataBytes: 0, logBytes: 0 };
    for (const [, kibibytes, path] of output.matchAll(/^(\d+)\s+\.\/(.+)$/gm)) {
        const name = path.split("/").at(-1) ?? "";
        if (layout.logs.test(name)) space.logBytes += Number(kibibytes) * 1024;
        else if (layout.data.test(name)) space.dataBytes += Number(kibibytes) * 1024;
    }
    return space.dataBytes + space.logBytes > 0 ? space : null;
}
