import { generatedDatabaseVariables } from "./generated-variables";

it("names the variables a database template writes, and none for an App", () => {
    expect(generatedDatabaseVariables("POSTGRES")).toEqual([
        "POSTGRES_DB",
        "POSTGRES_USER",
        "POSTGRES_PASSWORD",
        "PGDATA",
    ]);
    expect(generatedDatabaseVariables("REDIS")).toEqual(["REDIS_PASSWORD"]);
    expect(generatedDatabaseVariables("APP")).toEqual([]);
});
