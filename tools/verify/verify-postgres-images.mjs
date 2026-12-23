#!/usr/bin/env node
/**
 * Proves the PostgreSQL base and extension images as the Agent runs them:
 *
 *   node tools/verify/verify-postgres-images.mjs REPOSITORY VERSION [MAJOR...]
 *
 * The images are the ones docker-bake.hcl tags: REPOSITORY:<major>-VERSION and REPOSITORY:<major>-<extension>-VERSION,
 * already on this Docker host (`docker buildx bake --load postgres postgres-extension`). For each major:
 *
 * 1. Every extension image mounted read-only at /opt/fastploy/extensions/<name> (Docker's image mounts, as the Agent
 *    mounts a snapshot of the image), with the arguments the control plane gives a database: each extension's every
 *    SQL extension is created, the preloaded ones (pg_cron, pgaudit) included, and each answers a query.
 * 2. No restart: PostgreSQL starts with only the extensions directory, a bind with slave propagation of a shared
 *    directory on the Docker host, as the Agent binds it; pgvector and PostGIS are then mounted into that directory
 *    from outside, as the Agent mounts an extension enabled later, and CREATE EXTENSION works in the same postmaster.
 * 3. A minor update: data written by the official image of the previous patch (MAJOR.(minor-1)) is read by the base
 *    of the current one, from the data directory Fastploy databases use (/var/lib/fp-postgres/data).
 *
 * Needs Docker 28 or later (image mounts) and a Docker host where privileged containers may share mounts with the
 * host (`--pid=host`), as a Linux runner and OrbStack are.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const catalog = JSON.parse(readFileSync(path.join(root, "src/shared/postgres/postgres-extensions.json"), "utf8"));
const EXTENSIONS = "/opt/fastploy/extensions";
const HELPER = "alpine:3.25@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc";
const run = `fp-pg-proof-${process.pid}`;

const [repository, version, ...requested] = process.argv.slice(2);
if (!repository || !version) {
    console.error("Usage: verify-postgres-images.mjs REPOSITORY VERSION [MAJOR...]");
    process.exit(2);
}
const majors = requested.length ? requested : ["18", "19"];
const image = (major, extension) => `${repository}:${major}${extension ? `-${extension}` : ""}-${version}`;

function docker(args, { allowFailure = false, input } = {}) {
    const result = spawnSync("docker", args, { encoding: "utf8", input, maxBuffer: 64 * 1024 * 1024 });
    if (result.status !== 0 && !allowFailure)
        throw new Error(`docker ${args.join(" ")} failed:\n${result.stderr || result.stdout}`);
    return result;
}

/** psql inside the container as `login`; throws with PostgreSQL's error when a statement fails. */
function psql(container, login, statements) {
    const args = ["exec", container, "psql", ...login, "-v", "ON_ERROR_STOP=1", "-XAt"];
    for (const statement of statements) args.push("-c", statement);
    return docker(args).stdout.trim();
}

/** psql as the postgres user. */
const sql = (container, ...statements) => psql(container, ["-U", "postgres"], statements);

/** psql as an upgrade proof's database user, in its database, as a Fastploy database names them. */
const dbSql = (container, ...statements) => psql(container, ["-U", "fastploy", "-d", "app"], statements);

function waitReady(container) {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
        if (
            docker(["exec", container, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-q"], { allowFailure: true })
                .status === 0
        )
            return;
        const state = docker(["inspect", "-f", "{{.State.Running}}", container], { allowFailure: true });
        if (state.stdout.trim() === "false") break;
        spawnSync("sleep", ["1"]);
    }
    const logs = docker(["logs", container], { allowFailure: true });
    throw new Error(`${container} never accepted connections:\n${logs.stdout}${logs.stderr}`);
}

/**
 * The arguments and variables postgres-catalog.ts gives a database for the catalog's extensions, each mounted at
 * `directory(name)`: under its own name, or for the old major in an upgrade task as `<major>-<name>`.
 */
function postgresArguments(preload, directory = (name) => `${EXTENSIONS}/${name}`) {
    const directories = catalog.extensions.map(({ name }) => directory(name));
    const args = [
        "-c",
        `extension_control_path=$system:${directories.join(":")}`,
        "-c",
        `dynamic_library_path=$libdir:${directories.map((directory) => `${directory}/lib`).join(":")}`,
        "-c",
        `shared_preload_libraries=${["pg_stat_statements", ...preload].join(",")}`,
    ];
    if (preload.includes("pg_cron")) args.push("-c", "cron.database_name=postgres");
    return args;
}

const containers = [];
function start(name, options, command) {
    const container = `${run}-${name}`;
    containers.push(container);
    const password = randomBytes(16).toString("hex");
    docker(["run", "-d", "--name", container, "-e", `POSTGRES_PASSWORD=${password}`, ...options, ...command]);
    return container;
}

/** A query each catalog extension answers once created. */
const EXTENSION_CHECKS = {
    vector: "SELECT '[1,2,3]'::vector <-> '[1,2,4]'",
    postgis: "SELECT ST_AsText(ST_Transform(ST_SetSRID(ST_MakePoint(13.4, 52.5), 4326), 3857))",
    postgis_raster: "SELECT ST_Width(ST_MakeEmptyRaster(10, 10, 0, 0, 1))",
    address_standardizer:
        "SELECT house_num || ' ' || name FROM standardize_address('us_lex', 'us_gaz', 'us_rules', '1 Devonshire Place', 'Boston, MA 02109')",
    // Its functions name their own types unqualified: the geocoder runs with tiger on the search path.
    postgis_tiger_geocoder:
        "SET search_path = public, tiger; SELECT pprint_addy(normalize_address('1 Devonshire Place, Boston, MA 02109'))",
    pgrouting: "SELECT pgr_version()",
    pg_cron: "SELECT cron.schedule('fastploy-proof', '* * * * *', 'SELECT 1')",
    pg_partman: "SELECT extversion FROM pg_extension WHERE extname = 'pg_partman'",
    hypopg: "SELECT count(*) FROM hypopg_list_indexes",
    pg_repack: "SELECT repack.version()",
    pgaudit: "SHOW pgaudit.log",
};

/** Every SQL extension of every catalog extension, created in the container. */
function createExtensions(container) {
    for (const extension of catalog.extensions) {
        for (const name of extension.sql) sql(container, `CREATE EXTENSION IF NOT EXISTS "${name}" CASCADE`);
    }
}

/** Each catalog extension mounted from its image, every SQL extension created, the preloaded ones too. */
function proveMounted(major) {
    const preload = catalog.extensions.flatMap(({ preload: library }) => (library ? [library] : []));
    const args = postgresArguments(preload);
    const mounts = catalog.extensions.flatMap(({ name }) => [
        "--mount",
        `type=image,source=${image(major, name)},target=${EXTENSIONS}/${name}`,
    ]);
    const container = start(`mounted-${major}`, mounts, [image(major), "postgres", ...args]);
    waitReady(container);
    createExtensions(container);
    for (const [name, statement] of Object.entries(EXTENSION_CHECKS)) {
        const answer = sql(container, statement);
        console.log(`  ${major} ${name}: ${answer.split("\n").at(-1)}`);
    }
    const installed = sql(container, "SELECT count(*) FROM pg_extension WHERE extname <> 'plpgsql'");
    const expected = catalog.extensions.reduce((count, { sql: names }) => count + names.length, 0);
    if (Number(installed) < expected)
        throw new Error(`${major}: ${installed} extensions created, ${expected} expected`);
    console.log(`✓ PostgreSQL ${major}: every extension image mounts and creates its extensions`);
}

/** pgvector and PostGIS enabled in a running postmaster by mounting them from outside, as the Agent does. */
function proveLive(major) {
    const shared = `/var/tmp/${run}-${major}`;
    // The Agent's directory on a Server: a shared mount in the host's namespace, which each container binds as a slave.
    docker([
        "run",
        "--rm",
        "--privileged",
        "--pid=host",
        HELPER,
        "nsenter",
        "-t",
        "1",
        "-m",
        "sh",
        "-c",
        `mkdir -p ${shared} && mount --bind ${shared} ${shared} && mount --make-rshared ${shared}`,
    ]);
    try {
        const args = postgresArguments([]);
        const container = start(
            `live-${major}`,
            ["--mount", `type=bind,source=${shared},target=${EXTENSIONS},readonly,bind-propagation=rslave`],
            [image(major), "postgres", ...args],
        );
        waitReady(container);
        const started = sql(container, "SELECT pg_postmaster_start_time()");
        const available = () =>
            sql(container, "SELECT count(*) FROM pg_available_extensions WHERE name IN ('vector', 'postgis')");
        if (available() !== "0") throw new Error(`${major}: extensions available before they were mounted`);
        const helper = start(
            `mounter-${major}`,
            [
                "--privileged",
                "-v",
                `${shared}:/extensions:rshared`,
                "--mount",
                `type=image,source=${image(major, "vector")},target=/images/vector`,
                "--mount",
                `type=image,source=${image(major, "postgis")},target=/images/postgis`,
            ],
            [HELPER, "sleep", "600"],
        );
        docker([
            "exec",
            helper,
            "sh",
            "-c",
            "for name in vector postgis; do mkdir -p /extensions/$name && mount --bind -o ro /images/$name /extensions/$name; done",
        ]);
        sql(container, "CREATE EXTENSION vector", "CREATE EXTENSION postgis");
        sql(container, "SELECT ST_Transform(ST_SetSRID(ST_MakePoint(13.4, 52.5), 4326), 3857), '[1,2]'::vector");
        if (sql(container, "SELECT pg_postmaster_start_time()") !== started)
            throw new Error(`${major}: PostgreSQL restarted while the extensions were mounted`);
        console.log(`✓ PostgreSQL ${major}: pgvector and PostGIS mounted into the running database, no restart`);
        docker(["rm", "-f", helper]);
    } finally {
        docker(
            [
                "run",
                "--rm",
                "--privileged",
                "--pid=host",
                HELPER,
                "nsenter",
                "-t",
                "1",
                "-m",
                "sh",
                "-c",
                `umount -R ${shared}; rmdir ${shared}`,
            ],
            { allowFailure: true },
        );
    }
}

/** Data written by the previous patch's official image, read by the current base, as a redeploy of a minor update. */
function proveMinorUpdate(major) {
    const probe = start(`version-${major}`, [], [image(major), "postgres"]);
    waitReady(probe);
    const current = sql(probe, "SHOW server_version");
    const [, minor] = current.split(" ")[0].split(".").map(Number);
    if (!minor) {
        console.log(
            `- PostgreSQL ${major}: ${current} is the first release of ${major}, no earlier patch to update from`,
        );
        return;
    }
    const volume = `${run}-data-${major}`;
    const data = ["-e", "PGDATA=/var/lib/fp-postgres/data", "-v", `${volume}:/var/lib/fp-postgres`];
    const previous = start(`previous-${major}`, data, [`postgres:${major}.${minor - 1}-trixie`, "postgres"]);
    waitReady(previous);
    sql(previous, "CREATE TABLE proof (value text)", "INSERT INTO proof VALUES ('kept')");
    docker(["stop", "-t", "60", previous]);
    const next = start(`next-${major}`, data, [image(major), "postgres"]);
    waitReady(next);
    if (sql(next, "SELECT value FROM proof") !== "kept") throw new Error(`${major}: the data did not survive`);
    console.log(`✓ PostgreSQL ${major}: ${major}.${minor - 1} → ${current.split(" ")[0]} keeps its data`);
    docker(["rm", "-f", previous, next]);
    docker(["volume", "rm", volume], { allowFailure: true });
}

/** A data directory for Fastploy's database user (uid 70), as the Agent hands a new Volume to its container's user. */
function databaseVolume(name) {
    const volume = `${run}-${name}`;
    docker(["volume", "create", volume]);
    docker(["run", "--rm", "-v", `${volume}:/data`, HELPER, "chown", "70:70", "/data"]);
    return volume;
}

/**
 * The SQL an upgrade must keep: rows, a vector index and a spatial index, answered the same before and after. Many
 * places share an embedding, so the nearest one is asked by its distance: which of them an index answers first is its own.
 */
const UPGRADE_CHECKS = [
    "SELECT count(*) || ' ' || sum(id) FROM places",
    "SELECT embedding <-> '[1,1,1]' FROM places ORDER BY embedding <-> '[1,1,1]' LIMIT 1",
    "SELECT name FROM places WHERE ST_DWithin(location::geography, ST_SetSRID(ST_MakePoint(13.4, 52.5), 4326)::geography, 5000) ORDER BY name",
    "SELECT extname FROM pg_extension WHERE extname IN ('vector', 'postgis') ORDER BY extname",
];

/**
 * What an upgrade proof from one major to the next runs with: the database's volume and its options, and how it serves
 * a major, asks it UPGRADE_CHECKS and upgrades it with a set of the newer major's extension mounts.
 */
function upgradeProof(from, to) {
    const volume = databaseVolume(`upgrade-${from}-${to}`);
    const database = [
        "--user",
        "70:70",
        "-e",
        "PGDATA=/var/lib/fp-postgres/data",
        "-e",
        "POSTGRES_USER=fastploy",
        "-e",
        "POSTGRES_DB=app",
        "-v",
        `${volume}:/var/lib/fp-postgres`,
    ];
    const mounted = (major, directory = (name) => name) =>
        ["vector", "postgis"].flatMap((name) => [
            "--mount",
            `type=image,source=${image(major, name)},target=${EXTENSIONS}/${directory(name)}`,
        ]);
    const serve = (major, name) => {
        const container = start(
            name,
            [...database, ...mounted(major)],
            [image(major), "postgres", ...postgresArguments([])],
        );
        waitReady(container);
        return container;
    };
    const ask = (container) => UPGRADE_CHECKS.map((statement) => dbSql(container, statement));
    const upgrade = (newMounts) =>
        docker(
            [
                "run",
                "--rm",
                ...database,
                "--mount",
                `type=image,source=${image(from)},target=${EXTENSIONS}/postgres-${from}`,
                ...mounted(from, (name) => `${from}-${name}`),
                ...newMounts,
                "--entrypoint",
                "fastploy-upgrade-postgres",
                image(to),
                "--from",
                `${EXTENSIONS}/postgres-${from}`,
                ...postgresArguments([], (name) => `${EXTENSIONS}/${from}-${name}`),
                "--",
                ...postgresArguments([]),
            ],
            { allowFailure: true },
        );
    return { from, to, volume, mounted, serve, ask, upgrade };
}

/** The older major's database with pgvector, PostGIS, rows and both indexes, stopped once it answered the checks. */
function seedOld({ from, serve, ask }) {
    const old = serve(from, `upgrade-old-${from}`);
    dbSql(
        old,
        "CREATE EXTENSION vector",
        "CREATE EXTENSION postgis",
        "CREATE TABLE places (id int PRIMARY KEY, name text, embedding vector(3), location geometry(Point, 4326))",
        `INSERT INTO places SELECT i, 'place ' || i, ARRAY[i % 7, i % 5, i % 3]::vector,
            ST_SetSRID(ST_MakePoint(13.4 + i / 10000.0, 52.5), 4326) FROM generate_series(1, 2000) i`,
        "CREATE INDEX ON places USING hnsw (embedding vector_l2_ops)",
        "CREATE INDEX ON places USING gist (location)",
        "ANALYZE places",
    );
    const before = ask(old);
    docker(["stop", "-t", "60", old]);
    return { old, before };
}

/** Names each answer that changed, with both values. */
function assertKept(what, before, after) {
    const changed = UPGRADE_CHECKS.flatMap((statement, index) =>
        before[index] === after[index] ? [] : [`${statement}\n${before[index]}\n→\n${after[index]}`],
    );
    if (changed.length) throw new Error(`${what} changed the data:\n${changed.join("\n")}`);
}

/** An upgrade without the newer PostGIS fails on its library before it changes anything; the older major serves on. */
function proveRefused({ from, to, mounted, upgrade, serve, ask }, before) {
    const refused = upgrade(mounted(to).slice(0, 2));
    if (refused.status === 0 || !`${refused.stdout}${refused.stderr}`.includes("loadable libraries"))
        throw new Error(
            `${from} → ${to}: the upgrade without PostGIS ${to} did not fail on its library:\n${refused.stdout}${refused.stderr}`,
        );
    const stillOld = serve(from, `upgrade-kept-${from}`);
    assertKept(`${from} → ${to}: a refused upgrade`, before, ask(stillOld));
    docker(["stop", "-t", "60", stillOld]);
    console.log(`✓ PostgreSQL ${from} → ${to}: an upgrade missing an extension fails and leaves ${from} serving`);
    return stillOld;
}

/** The upgraded database runs the newer major, with statistics for its table. */
function checkNewMajor(container, from, to) {
    const version = dbSql(container, "SHOW server_version_num");
    if (!version.startsWith(to)) throw new Error(`${from} → ${to}: the upgraded database runs ${version}`);
    const statistics = dbSql(container, "SELECT count(*) FROM pg_stats WHERE tablename = 'places'");
    if (Number(statistics) === 0) throw new Error(`${from} → ${to}: the upgraded table has no statistics`);
}

/** The upgrade with both majors' extensions: the newer base serves the same data, indexes and extensions. */
function proveUpgraded({ from, to, mounted, upgrade, serve, ask }, before) {
    const upgraded = upgrade(mounted(to));
    if (upgraded.status !== 0)
        throw new Error(`${from} → ${to}: the upgrade failed:\n${upgraded.stdout}${upgraded.stderr}`);
    const next = serve(to, `upgrade-new-${to}`);
    checkNewMajor(next, from, to);
    const after = ask(next);
    assertKept(`${from} → ${to}: the upgrade`, before, after);
    console.log(
        `✓ PostgreSQL ${from} → ${to}: pgvector and PostGIS data, indexes and statistics kept (${after[0].split(" ")[0]} rows)`,
    );
    return next;
}

/**
 * The upgrade task: an older major's database with pgvector and PostGIS, stopped, upgraded in place by
 * `fastploy-upgrade-postgres` in the newer base, with the older base and both majors' extension images mounted as the
 * control plane mounts them; the newer base then serves the same data, indexes and extensions, with statistics. An
 * upgrade that cannot load an extension (the newer PostGIS left out) fails before it changes anything, and the older
 * major still serves the data.
 */
function proveUpgrade(from, to) {
    const proof = upgradeProof(from, to);
    const { old, before } = seedOld(proof);
    const stillOld = proveRefused(proof, before);
    const next = proveUpgraded(proof, before);
    docker(["rm", "-f", old, stillOld, next]);
    docker(["volume", "rm", proof.volume], { allowFailure: true });
}

let failed = false;
try {
    for (const major of majors) {
        proveMounted(major);
        proveLive(major);
        proveMinorUpdate(major);
    }
    for (const [index, major] of majors.slice(1).entries()) proveUpgrade(majors[index], major);
} catch (error) {
    failed = true;
    console.error(error instanceof Error ? error.message : error);
} finally {
    if (containers.length) docker(["rm", "-f", ...containers], { allowFailure: true });
}
process.exit(failed ? 1 : 0);
