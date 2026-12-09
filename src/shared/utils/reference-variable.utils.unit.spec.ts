import { databaseConnection } from "./reference-variable.utils";

const ref = (inner: string) => ["$", "{{", inner, "}}"].join("");

describe("databaseConnection", () => {
    it("connects by DATABASE_URL, REDIS_URL or MONGODB_URL", () => {
        expect(databaseConnection({ id: "a", name: "Postgres", appType: "POSTGRES" }, {})).toEqual({
            name: "DATABASE_URL",
            value: ref("postgres.DATABASE_URL"),
            existing: false,
        });
        expect(databaseConnection({ id: "b", name: "cache", appType: "REDIS" }, {})).toMatchObject({
            name: "REDIS_URL",
            value: ref("cache.URL"),
        });
        expect(databaseConnection({ id: "c", name: "docs", appType: "MONGODB" }, {}).name).toBe("MONGODB_URL");
    });

    it("prefixes the name the App already uses, and finds a connection made before", () => {
        const analytics = { id: "d", name: "Analytics DB", appType: "POSTGRES" };
        expect(databaseConnection(analytics, { DATABASE_URL: "postgres://elsewhere" }).name).toBe(
            "ANALYTICS_DB_DATABASE_URL",
        );
        expect(databaseConnection(analytics, { DB: ref("analytics-db.DATABASE_URL") })).toEqual({
            name: "DB",
            value: ref("analytics-db.DATABASE_URL"),
            existing: true,
        });
    });
});
