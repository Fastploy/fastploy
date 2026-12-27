import type { AppExtendedModel } from "@/shared/model/app-extended.model";

type DatabaseSettingsApp = Pick<AppExtendedModel, "appType" | "memoryLimit" | "memoryReservation">;

/** In the units the engines read, where 1 MB is 1,048,576 bytes. */
const MB = 1_048_576;
/** What PostgreSQL's planner assumes on its own, more than a small database's limit but served by the Server's cache. */
const POSTGRES_CACHE_MB = 4_096;
const ENGINE_BUFFER_MB = 128;
/** MySQL's memory apart from its buffer pool: about 450 MB idle, and what its connections and sorts take. */
const MYSQL_OWN_MB = 768;

/** The program an engine's image starts, which its entrypoint adds before arguments that name none. */
const PROGRAMS = new Set(["postgres", "mysqld", "mariadbd"]);

type Setting = { name: string; args: string[] };

const inSteps = (megabytes: number) => Math.floor(megabytes / ENGINE_BUFFER_MB) * ENGINE_BUFFER_MB;

function postgresSettings(memory: number): Setting[] {
    const buffers = inSteps(memory / 4);
    const cache = Math.floor((memory * 3) / 4);
    return [
        ...(buffers > ENGINE_BUFFER_MB
            ? [{ name: "shared_buffers", args: ["-c", `shared_buffers=${buffers}MB`] }]
            : []),
        ...(cache > POSTGRES_CACHE_MB
            ? [{ name: "effective_cache_size", args: ["-c", `effective_cache_size=${cache}MB`] }]
            : []),
    ];
}

function innodbSettings(memory: number): Setting[] {
    const pool = inSteps(Math.min(memory / 2, memory - MYSQL_OWN_MB));
    return pool > ENGINE_BUFFER_MB
        ? [{ name: "innodb_buffer_pool_size", args: [`--innodb-buffer-pool-size=${pool}M`] }]
        : [];
}

/**
 * MySQL keeps 30 days of its binary log unless told not to, a second copy of every write that only replicas and
 * restores to a point in time read, and Fastploy has neither for MySQL. MariaDB keeps none by itself.
 */
const NO_BINARY_LOG: Setting = { name: "log_bin", args: ["--skip-log-bin"] };

const SETTINGS: Record<string, (memory: number) => Setting[]> = {
    POSTGRES: postgresSettings,
    MYSQL: (memory) => [NO_BINARY_LOG, ...innodbSettings(memory)],
    MARIADB: innodbSettings,
};

/**
 * A database's arguments with the settings its memory allows, worked out at each deploy so that they follow its size:
 * the engines' own defaults suit a 512 MB machine. What the database's Start command already names stays as it is, and
 * one that runs another program is left alone.
 */
export function withDatabaseSettings(app: DatabaseSettingsApp, args: string[] | null): string[] | null {
    const settingsFor = SETTINGS[app.appType];
    const program = args?.[0];
    if (!settingsFor || (program && !program.startsWith("-") && !PROGRAMS.has(program))) return args;
    // The App's settings count memory in decimal megabytes.
    const memory = ((app.memoryLimit || app.memoryReservation || 0) * 1_000_000) / MB;
    const named = (args ?? []).join(" ").replaceAll("-", "_");
    const added = settingsFor(memory).filter(({ name }) => !named.includes(name));
    return added.length === 0 ? args : [...(args ?? []), ...added.flatMap((setting) => setting.args)];
}
