import { newDatabasePlan, restoredName } from "./new-database-restore.utils";

describe("newDatabasePlan", () => {
    it.each([
        ["18", 18],
        ["19", 19],
        // Continuous Backups also come from PostgreSQL 17, which Fastploy doesn't add: the next major it runs reads it.
        ["17", 18],
        [null, 19],
    ] as const)("adds PostgreSQL for a Backup of %s on %s", (version, major) => {
        expect(newDatabasePlan("POSTGRESQL", version)).toEqual({ appType: "POSTGRES", postgresMajor: major });
    });

    it("adds the template's version of the other engines, which reads older Backups", () => {
        expect(newDatabasePlan("MYSQL", "8.4")).toEqual({ appType: "MYSQL", postgresMajor: undefined });
        expect(newDatabasePlan("MARIADB", "11.4")).toEqual({ appType: "MARIADB", postgresMajor: undefined });
        expect(newDatabasePlan("MONGODB", "8.0")).toEqual({ appType: "MONGODB", postgresMajor: undefined });
        expect(newDatabasePlan("CLICKHOUSE", "25.8")).toEqual({ appType: "CLICKHOUSE", postgresMajor: undefined });
    });

    it("refuses a Backup newer than the version it would add", () => {
        expect(() => newDatabasePlan("POSTGRESQL", "20")).toThrow(
            "This Backup is from PostgreSQL 20 and restores into PostgreSQL 20 or newer, not 19.0.",
        );
        expect(() => newDatabasePlan("MYSQL", "10.1")).toThrow("restores into MySQL 10.1 or newer");
    });
});

describe("restoredName", () => {
    it("names the copy after its database unless the person named it", () => {
        expect(restoredName("shop", undefined)).toBe("shop-restored");
        expect(restoredName(undefined, "  ")).toBe("database-restored");
        expect(restoredName("shop", " orders-copy ")).toBe("orders-copy");
    });
});
