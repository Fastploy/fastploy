import {
    catalogExtensionOf,
    defaultPostgresMajor,
    enablingRestarts,
    nextPostgresMajor,
    POSTGRES_CATALOG_EXTENSIONS,
    POSTGRES_VERSIONS,
    postgresServerSettings,
    withRequiredExtensions,
} from "./postgres-catalog";

describe("the PostgreSQL catalog", () => {
    it("offers a new major by default only once its first fixes shipped", () => {
        expect(defaultPostgresMajor()).toBe(
            POSTGRES_VERSIONS.findLast(({ version }) => !version.endsWith(".0"))?.major,
        );
    });

    it("mounts what an extension requires, and finds an extension by any SQL extension its image makes", () => {
        expect(withRequiredExtensions(["pgrouting"])).toEqual(["postgis", "pgrouting"]);
        expect(withRequiredExtensions(["pg_cron", "vector", "unknown", "vector"])).toEqual(["vector", "pg_cron"]);
        expect(catalogExtensionOf("postgis_topology")?.name).toBe("postgis");
        expect(catalogExtensionOf("pg_trgm")).toBeUndefined();
    });

    it("puts every extension on the search paths, and preloads only the enabled ones that need it", () => {
        const settings = postgresServerSettings(["vector", "pg_cron"]);
        const value = (name: string) => settings.find((setting) => setting.startsWith(`${name}=`))?.split("=")[1];
        for (const { name } of POSTGRES_CATALOG_EXTENSIONS) {
            expect(value("extension_control_path")).toContain(`/opt/fastploy/extensions/${name}`);
            expect(value("dynamic_library_path")).toContain(`/opt/fastploy/extensions/${name}/lib`);
        }
        expect(value("extension_control_path")?.startsWith("$system:")).toBe(true);
        expect(value("shared_preload_libraries")).toBe("pg_stat_statements,pg_cron");
        expect(settings).toContain("cron.database_name=$(POSTGRES_DB)");
        // Its jobs connect without a password, which only the Unix socket's trust admits.
        expect(settings).toContain("cron.host=/var/run/postgresql");
        // Enabling one that needs no preload changes nothing but the mounts.
        expect(postgresServerSettings(["vector", "postgis"])).toEqual(postgresServerSettings([]));
    });

    it("upgrades a major to the next one Fastploy runs, and the newest to none", () => {
        expect(nextPostgresMajor(18)).toBe(19);
        expect(nextPostgresMajor(POSTGRES_VERSIONS[POSTGRES_VERSIONS.length - 1].major)).toBeUndefined();
    });

    it("finds each extension where its directory says, as an upgrade mounts the old major's beside the new", () => {
        const settings = postgresServerSettings(["vector"], (name) => `/opt/fastploy/extensions/18-${name}`);
        const value = (name: string) => settings.find((setting) => setting.startsWith(`${name}=`))?.split("=")[1];
        expect(value("extension_control_path")).toContain("/opt/fastploy/extensions/18-vector");
        expect(value("dynamic_library_path")).toContain("/opt/fastploy/extensions/18-postgis/lib");
        expect(value("extension_control_path")).not.toContain("/opt/fastploy/extensions/vector");
    });

    it("restarts the database only for an extension PostgreSQL must preload, and only the first time", () => {
        expect(enablingRestarts("vector", [])).toBe(false);
        expect(enablingRestarts("pgrouting", [])).toBe(false);
        expect(enablingRestarts("pg_cron", [])).toBe(true);
        expect(enablingRestarts("pgaudit", ["pgaudit"])).toBe(false);
    });
});
