import { withDatabaseSettings } from "./database-settings.utils";

const app = (appType: string, memoryLimit: number | null, memoryReservation: number | null = null) =>
    ({ appType, memoryLimit, memoryReservation }) as Parameters<typeof withDatabaseSettings>[0];

describe("a database's settings", () => {
    it("give PostgreSQL a quarter of its memory once that is more than its own default", () => {
        expect(withDatabaseSettings(app("POSTGRES", 512), ["-c", "wal_level=replica"])).toEqual([
            "-c",
            "wal_level=replica",
        ]);
        expect(withDatabaseSettings(app("POSTGRES", 2_148), null)).toEqual(["-c", "shared_buffers=512MB"]);
        expect(withDatabaseSettings(app("POSTGRES", 17_180), null)).toEqual([
            "-c",
            "shared_buffers=4096MB",
            "-c",
            "effective_cache_size=12288MB",
        ]);
    });

    it.each([
        [1_024, null],
        [1_100, "256M"],
        [2_148, "1024M"],
        [8_590, "4096M"],
    ])("leave MySQL in %i MB the memory it needs besides its buffer pool", (memory, pool) => {
        const expected = pool ? [`--innodb-buffer-pool-size=${pool}`] : [];
        expect(withDatabaseSettings(app("MARIADB", memory), null) ?? []).toEqual(expected);
        expect(withDatabaseSettings(app("MYSQL", memory), null)).toEqual(["--skip-log-bin", ...expected]);
    });

    it("count the memory reserved for a database without a limit", () => {
        expect(withDatabaseSettings(app("MARIADB", null, 2_148), null)).toEqual(["--innodb-buffer-pool-size=1024M"]);
        expect(withDatabaseSettings(app("MARIADB", null), null)).toBeNull();
    });

    it("leave what the Start command names, and other programs", () => {
        const own = ["mysqld", "--log-bin=mysql-bin", "--innodb_buffer_pool_size=1G"];
        expect(withDatabaseSettings(app("MYSQL", 8_590), own)).toBe(own);
        const script = ["sh", "-c", "exec mysqld"];
        expect(withDatabaseSettings(app("MYSQL", 8_590), script)).toBe(script);
        expect(withDatabaseSettings(app("REDIS", 8_590), null)).toBeNull();
        expect(withDatabaseSettings(app("APP", 8_590), ["node"])).toEqual(["node"]);
    });
});
