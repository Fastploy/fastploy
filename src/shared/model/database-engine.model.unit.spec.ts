import { databaseEngineLabel } from "./database-engine.model";

it("names each engine as people write it, and passes an unknown type through", () => {
    expect(["POSTGRES", "MYSQL", "MARIADB", "MONGODB", "CLICKHOUSE", "REDIS"].map(databaseEngineLabel)).toEqual([
        "PostgreSQL",
        "MySQL",
        "MariaDB",
        "MongoDB",
        "ClickHouse",
        "Redis",
    ]);
    expect(databaseEngineLabel("CASSANDRA")).toBe("CASSANDRA");
});
