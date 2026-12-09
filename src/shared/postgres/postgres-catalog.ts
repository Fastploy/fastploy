import * as z from "zod";
import catalog from "./postgres-extensions.json";

/**
 * The PostgreSQL majors a database chooses from, each with the patch release its base image runs:
 * infra/app-postgres/<major>/Dockerfile builds from `postgres:<version>-trixie`, and postgres-catalog.unit.spec.ts
 * holds this list to those Dockerfiles and to docker-bake.hcl. A database stays on its major and runs its newest patch
 * at every deploy; changing major is an upgrade.
 */
export const POSTGRES_VERSIONS = [
    { major: 18, version: "18.7" },
    { major: 19, version: "19.0" },
] as const;

export type PostgresMajor = (typeof POSTGRES_VERSIONS)[number]["major"];

export const POSTGRES_MAJORS: PostgresMajor[] = POSTGRES_VERSIONS.map(({ major }) => major);

export const isPostgresMajor = (value: unknown): value is PostgresMajor =>
    POSTGRES_MAJORS.includes(value as PostgresMajor);

export const postgresMajorZodModel = z
    .number()
    .int()
    .refine(isPostgresMajor, `Choose PostgreSQL ${POSTGRES_MAJORS.join(" or ")}.`) as z.ZodType<PostgresMajor>;

/** The major an upgrade of this one goes to: the next Fastploy runs, or undefined for the newest. */
export function nextPostgresMajor(major: PostgresMajor): PostgresMajor | undefined {
    return POSTGRES_MAJORS.find((candidate) => candidate > major);
}

/** The patch release a major runs, such as 18.7. */
export function postgresVersion(major: PostgresMajor): string {
    return POSTGRES_VERSIONS.find((item) => item.major === major)?.version ?? String(major);
}

/**
 * The major a new database gets: the newest one past its first release (x.1), so a brand-new major waits for its
 * first round of fixes; 18 until 19.1 ships, then 19.
 */
export function defaultPostgresMajor(): PostgresMajor {
    const settled = POSTGRES_VERSIONS.filter(({ version }) => Number(version.split(".")[1]) >= 1);
    return (settled.at(-1) ?? POSTGRES_VERSIONS[0]).major;
}

/** One extension Fastploy builds as its own image per major (infra/postgres-extensions). */
type PostgresCatalogExtension = {
    /** The image's tag suffix and its directory under /opt/fastploy/extensions, such as vector. */
    name: string;
    /** The catalog extensions whose images it needs mounted too: pgRouting needs PostGIS. */
    requires: string[];
    /** The library it needs in `shared_preload_libraries`, so enabling it restarts the database once. */
    preload: string | null;
    /** The extensions `CREATE EXTENSION` makes from its image, its own first. */
    sql: string[];
};

export const POSTGRES_CATALOG_EXTENSIONS: PostgresCatalogExtension[] = catalog.extensions.map(
    ({ name, requires, preload, sql }) => ({ name, requires, preload, sql }),
);

/** Where the Agent mounts each enabled extension's image, at `<root>/<name>`. */
export const POSTGRES_EXTENSIONS_ROOT = "/opt/fastploy/extensions";

/** The libraries every database preloads, enabled extensions or not. */
const ALWAYS_PRELOADED = ["pg_stat_statements"];

/** The catalog extension whose image offers a SQL extension, such as postgis for postgis_topology. */
export function catalogExtensionOf(sqlName: string): PostgresCatalogExtension | undefined {
    return POSTGRES_CATALOG_EXTENSIONS.find(({ sql }) => sql.includes(sqlName));
}

/** The catalog extensions to mount for these, with the ones they require, in catalog order; unknown names drop out. */
export function withRequiredExtensions(names: readonly string[]): string[] {
    const wanted = new Set<string>();
    const add = (name: string) => {
        const extension = POSTGRES_CATALOG_EXTENSIONS.find((item) => item.name === name);
        if (!extension || wanted.has(name)) return;
        wanted.add(name);
        for (const required of extension.requires) add(required);
    };
    for (const name of names) add(name);
    return POSTGRES_CATALOG_EXTENSIONS.filter(({ name }) => wanted.has(name)).map(({ name }) => name);
}

/** The libraries a database with these catalog extensions preloads. */
export function preloadedLibraries(enabled: readonly string[]): string[] {
    const preloads = POSTGRES_CATALOG_EXTENSIONS.filter(({ name, preload }) => preload && enabled.includes(name));
    return [...ALWAYS_PRELOADED, ...preloads.map(({ preload }) => preload as string)];
}

/**
 * The server settings a database runs with: every catalog extension's directory on the search paths, mounted or not,
 * so enabling a non-preloaded one only mounts its image (PostgreSQL skips directories that do not exist), and the
 * preloaded libraries of the enabled ones. pg_cron schedules jobs in the App's own database, run over the Unix socket. Each extension's image is
 * at `directory(name)`, its own name under the root unless an upgrade mounts the old major's elsewhere.
 */
export function postgresServerSettings(
    enabled: readonly string[],
    directory = (name: string) => `${POSTGRES_EXTENSIONS_ROOT}/${name}`,
): string[] {
    const directories = POSTGRES_CATALOG_EXTENSIONS.map(({ name }) => directory(name));
    const settings = [
        `extension_control_path=$system:${directories.join(":")}`,
        `dynamic_library_path=$libdir:${directories.map((directory) => `${directory}/lib`).join(":")}`,
        `shared_preload_libraries=${preloadedLibraries(enabled).join(",")}`,
    ];
    // Its jobs connect over the Unix socket, which trusts local users: over TCP, as by default, they have no password.
    if (enabled.includes("pg_cron"))
        settings.push("cron.database_name=$(POSTGRES_DB)", "cron.host=/var/run/postgresql");
    return settings.flatMap((setting) => ["-c", setting]);
}

/** Whether turning on this catalog extension in a database running with `running` mounted restarts it. */
export function enablingRestarts(name: string, running: readonly string[]): boolean {
    const added = withRequiredExtensions([name]).filter((item) => !running.includes(item));
    return POSTGRES_CATALOG_EXTENSIONS.some((item) => added.includes(item.name) && item.preload);
}
