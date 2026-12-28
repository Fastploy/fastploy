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
    /** Before the first deploy: whether the database starts with it. */
    planned?: boolean;
    /** Chosen before the first deploy, and not created since. */
    waiting?: boolean;
    /** Why the last try to create it failed. */
    problem?: string;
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
 * The extensions people can create that the database template's image ships (infra/app-postgres), each with
 * PostgreSQL's own comment, so fastploy.yaml is checked and a new database's are chosen before anything runs. Update
 * the list with the image:
 * `docker run --rm --entrypoint sh IMAGE -c 'grep ^comment /usr/share/postgresql/18/extension/*.control'`.
 */
export const POSTGRES_EXTENSION_COMMENTS: Record<string, string> = {
    address_standardizer: "Parse addresses into constituent elements (street name, number, etc)",
    address_standardizer_data_us: "Address Standardizer US dataset example",
    autoinc: "functions for autoincrementing fields",
    bloom: "bloom access method - signature file based index",
    btree_gin: "support for indexing common datatypes in GIN",
    btree_gist: "support for indexing common datatypes in GiST",
    citext: "data type for case-insensitive character strings",
    cube: "data type for multidimensional cubes",
    dblink: "connect to other PostgreSQL databases from within a database",
    dict_int: "text search dictionary template for integers",
    dict_xsyn: "text search dictionary template for extended synonym processing",
    earthdistance: "calculate great-circle distances on the surface of the Earth",
    fuzzystrmatch: "determine similarities and distance between strings",
    hstore: "data type for storing sets of (key, value) pairs",
    hypopg: "Hypothetical indexes for PostgreSQL",
    insert_username: "functions for tracking who changed a table",
    intarray: "functions, operators, and index support for 1-D arrays of integers",
    isn: "data types for international product numbering standards",
    ltree: "data type for hierarchical tree-like structures",
    moddatetime: "functions for tracking last modification time",
    pgaudit: "provides auditing functionality",
    pg_cron: "Job scheduler for PostgreSQL",
    pgcrypto: "cryptographic functions",
    pg_partman: "Extension to manage partitioned tables by time or ID",
    pg_prewarm: "prewarm relation data",
    pg_repack: "Reorganize tables in PostgreSQL databases with minimal locks",
    pgrouting: "pgRouting Extension",
    pgrowlocks: "show row-level locking information",
    pg_stat_statements: "track planning and execution statistics of all SQL statements executed",
    pgstattuple: "show tuple-level statistics",
    pg_trgm: "text similarity measurement and index searching based on trigrams",
    postgis: "PostGIS geometry and geography spatial types and functions",
    postgis_raster: "PostGIS raster types and functions",
    postgis_sfcgal: "PostGIS SFCGAL functions",
    postgis_tiger_geocoder: "PostGIS tiger geocoder and reverse geocoder",
    postgis_topology: "PostGIS topology spatial types and functions",
    postgres_fdw: "foreign-data wrapper for remote PostgreSQL servers",
    refint: "functions for implementing referential integrity (obsolete)",
    seg: "data type for representing line segments or floating-point intervals",
    sslinfo: "information about SSL certificates",
    tablefunc: "functions that manipulate whole tables, including crosstab",
    tcn: "Triggered change notifications",
    tsm_system_rows: "TABLESAMPLE method which accepts number of rows as a limit",
    tsm_system_time: "TABLESAMPLE method which accepts time in milliseconds as a limit",
    unaccent: "text search dictionary that removes accents",
    "uuid-ossp": "generate universally unique identifiers (UUIDs)",
    vector: "vector data type and ivfflat and hnsw access methods",
};

/** How a Stack member's managed fields record an extension fastploy.yaml created. */
export const managedExtensionField = (name: string) => `extensions.${name}`;

export function managedExtensionName(field: string) {
    return field.startsWith("extensions.") ? field.slice("extensions.".length) : undefined;
}

/** The extensions people can create, in the dashboard or from fastploy.yaml. */
export const OFFERED_POSTGRES_EXTENSIONS = Object.keys(POSTGRES_EXTENSION_COMMENTS);

export function postgresExtensionLabel(name: string) {
    return POSTGRES_EXTENSION_DETAILS[name]?.label ?? name;
}
