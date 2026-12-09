import * as z from "zod";

/**
 * Each of the two poolers keeps up to this many connections open; together they stay below
 * PostgreSQL's default of 100 and leave room for direct connections.
 */
export const MAX_CONNECTION_POOL_SIZE = 40;

export const connectionPoolingZodModel = z.object({
    connectionPooling: z.boolean(),
    connectionPoolSize: z
        .number({ error: "Enter a pool size." })
        .int()
        .min(1, "Keep at least 1 connection.")
        .max(MAX_CONNECTION_POOL_SIZE, `Use at most ${MAX_CONNECTION_POOL_SIZE} connections.`),
});

export type ConnectionPoolingModel = z.infer<typeof connectionPoolingZodModel>;

/**
 * A PostgreSQL database's version, as its Version row shows it: its major and the release it runs, the
 * major it can upgrade to in place, its latest upgrade or Undo with where it is, and until when Undo is possible.
 */
export const postgresUpgradeStatusZodModel = z
    .object({
        major: z.number(),
        version: z.string(),
        next: z.object({ major: z.number(), version: z.string() }).nullable(),
        latest: z
            .object({
                id: z.string(),
                kind: z.enum(["UPGRADE", "UNDO"]),
                fromMajor: z.number(),
                toMajor: z.number(),
                status: z.enum(["RUNNING", "COMPLETED", "FAILED"]),
                /** SWAPPED once it completed. */
                phase: z.enum(["STOPPING", "SAVING", "CLONING", "UPGRADING", "SWAPPED"]),
                error: z.string().nullable(),
                createdAt: z.date(),
                finishedAt: z.date().nullable(),
            })
            .nullable(),
        undo: z.object({ upgradeId: z.string(), until: z.date() }).nullable(),
    })
    .nullable();
export type PostgresUpgradeStatus = z.infer<typeof postgresUpgradeStatusZodModel>;

/** Extension names are plain identifiers; anything else never reaches SQL. */
export const postgresExtensionNameZodModel = z.string().regex(/^[a-z0-9_-]{1,63}$/, "Unknown extension.");

/**
 * One extension the database offers, as PostgreSQL reports it, or a catalog extension it can mount (no version until
 * then). `restarts` says whether turning it on restarts the database, for one PostgreSQL must preload.
 */
export type PostgresExtensionModel = {
    name: string;
    defaultVersion: string;
    installedVersion?: string;
    schema?: string;
    comment: string;
    restarts?: boolean;
};

type ExtensionDetails = {
    label?: string;
    description?: string;
    /** Other words people search for. */
    terms?: string[];
    docs?: string;
    /** What removing it takes away, beyond breaking queries that use it. */
    removal?: string;
    featured?: boolean;
};

const contribDocs = (page: string) => `https://www.postgresql.org/docs/current/${page}.html`;

/** Friendlier names and links for the extensions people reach for; PostgreSQL's own comment covers the rest. */
export const POSTGRES_EXTENSION_DETAILS: Record<string, ExtensionDetails> = {
    vector: {
        label: "pgvector",
        description: "Store AI embeddings and search them by similarity.",
        terms: ["pgvector", "embedding", "ai"],
        docs: "https://github.com/pgvector/pgvector",
        featured: true,
    },
    postgis: {
        label: "PostGIS",
        description: "Geospatial types, indexes, and queries.",
        terms: ["gis", "geo", "spatial", "map"],
        docs: "https://postgis.net/documentation/",
        featured: true,
    },
    pg_trgm: {
        description: "Fuzzy text search with trigram matching.",
        terms: ["fuzzy", "search", "similarity"],
        docs: contribDocs("pgtrgm"),
        featured: true,
    },
    "uuid-ossp": {
        description: "Generate UUIDs in SQL.",
        terms: ["uuid"],
        docs: contribDocs("uuid-ossp"),
        featured: true,
    },
    pgcrypto: {
        description: "Hashing and encryption functions.",
        terms: ["hash", "encrypt", "crypto"],
        docs: contribDocs("pgcrypto"),
        featured: true,
    },
    citext: { description: "Case-insensitive text.", docs: contribDocs("citext"), featured: true },
    hstore: { description: "Key-value pairs in a single column.", docs: contribDocs("hstore"), featured: true },
    pg_cron: {
        description: "Schedule SQL jobs with cron syntax.",
        terms: ["cron", "schedule", "jobs"],
        docs: "https://github.com/citusdata/pg_cron",
        removal: "Removing pg_cron deletes every cron job.",
        featured: true,
    },
    pg_stat_statements: {
        description: "Track how often and how long each query runs.",
        terms: ["performance", "slow queries"],
        docs: contribDocs("pgstatstatements"),
        featured: true,
    },
    pg_partman: {
        description: "Create and retire time or ID partitions automatically.",
        terms: ["partition"],
        docs: "https://github.com/pgpartman/pg_partman",
        removal: "New partitions stop being created and retention stops being enforced.",
    },
    pgrouting: {
        label: "pgRouting",
        description: "Shortest paths and routing on PostGIS networks.",
        docs: "https://pgrouting.org",
    },
    hypopg: {
        description: "Try indexes hypothetically before building them.",
        docs: "https://github.com/HypoPG/hypopg",
    },
    pg_repack: {
        description: "Remove table and index bloat without long locks.",
        docs: "https://reorg.github.io/pg_repack/",
    },
    pgaudit: { description: "Log who ran which statements for audits.", docs: "https://github.com/pgaudit/pgaudit" },
    unaccent: { description: "Search text regardless of accents.", docs: contribDocs("unaccent") },
    fuzzystrmatch: {
        description: "Soundex, Levenshtein, and other string distances.",
        docs: contribDocs("fuzzystrmatch"),
    },
    ltree: { description: "Store and query tree-shaped paths.", docs: contribDocs("ltree") },
};

/** Internal and debugging extensions nobody installs from a list. */
const HIDDEN_POSTGRES_EXTENSIONS = new Set([
    "adminpack",
    "amcheck",
    "file_fdw",
    "intagg",
    "lo",
    "old_snapshot",
    "pageinspect",
    "pg_buffercache",
    "pg_freespacemap",
    "pg_logicalinspect",
    "pg_surgery",
    "pg_visibility",
    "pg_walinspect",
    "plpgsql",
    "xml2",
]);

/** PostGIS also ships version-suffixed aliases such as postgis-3 for the same extensions. */
export function isHiddenPostgresExtension(name: string) {
    return HIDDEN_POSTGRES_EXTENSIONS.has(name) || name.endsWith("-3");
}

/**
 * Extensions the database template's image ships (infra/app-postgres), so fastploy.yaml can be checked
 * offline. Update the list with the image:
 * `docker run --rm --entrypoint sh IMAGE -c 'ls /usr/share/postgresql/18/extension/*.control'`.
 */
const POSTGRES_IMAGE_EXTENSIONS = [
    "address_standardizer",
    "address_standardizer_data_us",
    "amcheck",
    "autoinc",
    "bloom",
    "btree_gin",
    "btree_gist",
    "citext",
    "cube",
    "dblink",
    "dict_int",
    "dict_xsyn",
    "earthdistance",
    "file_fdw",
    "fuzzystrmatch",
    "hstore",
    "hypopg",
    "insert_username",
    "intagg",
    "intarray",
    "isn",
    "lo",
    "ltree",
    "moddatetime",
    "pageinspect",
    "pgaudit",
    "pg_buffercache",
    "pg_cron",
    "pgcrypto",
    "pg_freespacemap",
    "pg_logicalinspect",
    "pg_partman",
    "pg_prewarm",
    "pg_repack",
    "pgrouting",
    "pgrowlocks",
    "pg_stat_statements",
    "pgstattuple",
    "pg_surgery",
    "pg_trgm",
    "pg_visibility",
    "pg_walinspect",
    "plpgsql",
    "postgis",
    "postgis_raster",
    "postgis_sfcgal",
    "postgis_tiger_geocoder",
    "postgis_topology",
    "postgres_fdw",
    "refint",
    "seg",
    "sslinfo",
    "tablefunc",
    "tcn",
    "tsm_system_rows",
    "tsm_system_time",
    "unaccent",
    "uuid-ossp",
    "vector",
    "xml2",
];

/** How a Stack member's managed fields record an extension fastploy.yaml created. */
export const managedExtensionField = (name: string) => `extensions.${name}`;

export function managedExtensionName(field: string) {
    return field.startsWith("extensions.") ? field.slice("extensions.".length) : undefined;
}

/** The extensions people can create, in the dashboard or from fastploy.yaml. */
export const OFFERED_POSTGRES_EXTENSIONS = POSTGRES_IMAGE_EXTENSIONS.filter((name) => !isHiddenPostgresExtension(name));

export function postgresExtensionLabel(name: string) {
    return POSTGRES_EXTENSION_DETAILS[name]?.label ?? name;
}
