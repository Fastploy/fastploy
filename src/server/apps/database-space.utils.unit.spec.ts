import { databaseSpaceCommand, databaseSpaceOf } from "./database-space.utils";

const KIB = 1024;

// As each engine's image lays its folder out, `du -k` of a new database.
it.each([
    [
        "POSTGRES",
        "4\t./18/docker/pg_logical\n22752\t./18/docker/base\n16384\t./18/docker/pg_wal\n524\t./18/docker/global\n39756\t./18/docker\n39756\t./18\n39756\t.",
        { data: 22_752 + 524, logs: 16_384 },
    ],
    [
        "MYSQL",
        "102400\t./#innodb_redo\n31744\t./mysql.ibd\n16384\t./undo_001\n12288\t./ibdata1\n12288\t./#ib_16384_1.dblwr\n2912\t./binlog.000001\n4\t./binlog.index\n800\t./#innodb_temp\n500\t./shop\n213452\t.",
        { data: 31_744 + 12_288 + 500, logs: 102_400 + 16_384 + 12_288 + 2_912 + 4 + 800 },
    ],
    [
        "MARIADB",
        "98304\t./ib_logfile0\n12288\t./ibdata1\n10240\t./undo001\n4784\t./aria_log.00000001\n24\t./tc.log\n6876\t./mysql\n165904\t.",
        { data: 12_288 + 6_876, logs: 98_304 + 10_240 + 4_784 + 24 },
    ],
    [
        "MONGODB",
        "204800\t./journal\n96\t./diagnostic.data\n40\t./collection-1.wt\n204996\t.",
        { data: 40, logs: 204_896 },
    ],
])("tells %s's data from its own logs", (appType, output, { data, logs }) => {
    expect(databaseSpaceOf(appType, output)).toEqual({ dataBytes: data * KIB, logBytes: logs * KIB });
});

it("counts nothing for Redis, whose files are its data, and nothing from an empty answer", () => {
    expect(databaseSpaceCommand("REDIS", "/data")).toBeUndefined();
    expect(databaseSpaceOf("REDIS", "4\t./dump.rdb")).toBeNull();
    expect(databaseSpaceOf("POSTGRES", "")).toBeNull();
});

it("passes the Volume's path as an argument, never as shell", () => {
    const command = databaseSpaceCommand("POSTGRES", '/data"; rm -rf /');
    expect(command?.[2]).toBe('cd "$1" && { du -k -d 3 . 2>/dev/null; true; }');
    expect(command?.at(-1)).toBe('/data"; rm -rf /');
});
