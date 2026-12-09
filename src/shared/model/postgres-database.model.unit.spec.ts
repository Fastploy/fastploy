import {
    connectionPoolingZodModel,
    isHiddenPostgresExtension,
    managedExtensionField,
    managedExtensionName,
    OFFERED_POSTGRES_EXTENSIONS,
    POSTGRES_EXTENSION_DETAILS,
    postgresExtensionLabel,
    postgresExtensionNameZodModel,
} from "./postgres-database.model";

const settings = { connectionPooling: true, connectionPoolSize: 20 };
const firstError = (input: unknown) => connectionPoolingZodModel.safeParse(input).error?.issues[0]?.message;

it("keeps each pool between 1 and 40 connections", () => {
    expect(connectionPoolingZodModel.safeParse(settings).success).toBe(true);
    expect(firstError({ ...settings, connectionPoolSize: 0 })).toBe("Keep at least 1 connection.");
    expect(firstError({ ...settings, connectionPoolSize: 41 })).toBe("Use at most 40 connections.");
    expect(firstError({ ...settings, connectionPoolSize: undefined })).toBe("Enter a pool size.");
});

it("accepts only plain extension names", () => {
    for (const name of ["vector", "uuid-ossp", "pg_trgm"])
        expect(postgresExtensionNameZodModel.safeParse(name).success).toBe(true);
    for (const name of ['vector"; DROP TABLE x', "Vector", ""])
        expect(postgresExtensionNameZodModel.safeParse(name).success).toBe(false);
});

it("hides internal extensions and PostGIS aliases, and names the popular ones", () => {
    expect(isHiddenPostgresExtension("plpgsql")).toBe(true);
    expect(isHiddenPostgresExtension("postgis-3")).toBe(true);
    expect(isHiddenPostgresExtension("postgis")).toBe(false);
    expect(postgresExtensionLabel("vector")).toBe("pgvector");
    expect(postgresExtensionLabel("cube")).toBe("cube");
});

it("offers what the image ships, without internal extensions, including every one it describes", () => {
    expect(OFFERED_POSTGRES_EXTENSIONS).toEqual(expect.arrayContaining(Object.keys(POSTGRES_EXTENSION_DETAILS)));
    expect(OFFERED_POSTGRES_EXTENSIONS).not.toContain("plpgsql");
    for (const name of OFFERED_POSTGRES_EXTENSIONS)
        expect(postgresExtensionNameZodModel.safeParse(name).success).toBe(true);
});

it("records extensions fastploy.yaml created among a Stack member's managed fields", () => {
    expect(managedExtensionField("vector")).toBe("extensions.vector");
    expect(managedExtensionName("extensions.uuid-ossp")).toBe("uuid-ossp");
    expect(managedExtensionName("env.DATABASE_URL")).toBeUndefined();
});
