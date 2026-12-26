import { readFile } from "node:fs/promises";
import path from "node:path";
import { POSTGRES_VERSIONS } from "@/shared/postgres/postgres-catalog";
import { allTemplates } from "@/shared/templates/all.templates";
import { PGBOUNCER_IMAGE } from "../apps/connection-pooler.utils";
import { RAILPACK_FRONTEND_IMAGE } from "../builds/build-script.utils";
import { BUILDKIT_IMAGE } from "../builds/build-workspace.constants";
import { REGISTRY_IMAGE } from "../compute/compute-registry.service";
import { imageVersion, PLAIN_VERSION } from "./upstream-release.utils";

/**
 * `tags` reads a repository that tags its versions without publishing GitHub releases, so without dates or notes.
 * Images without GitHub releases come from Docker Hub tags, with notes on the project's own site. `lts` follows the
 * line upstream's `lts` tag points at, instead of the short-lived releases ahead of it.
 */
export type UpstreamSource =
    | { kind: "github"; repository: string; tags?: true }
    | { kind: "docker"; repository: string; notesUrl: (version: string) => string; lts?: true };

export type UpstreamDependency = {
    id: string;
    name: string;
    group: "Server runtime" | "Builds and registry" | "Databases" | "Control plane";
    purpose: string;
    source: UpstreamSource;
    /** Reads both the pinned version and upstream tags; its groups hold the numbers that order versions. */
    pattern: RegExp;
    /** Where an update changes the pin, for the person or agent who takes it on. */
    pinnedIn: string;
    /** Read from the pin itself so it never drifts. */
    current: () => Promise<string> | string;
};

const github = (repository: string): UpstreamSource => ({ kind: "github", repository });

function templateImage(repository: string) {
    const image = allTemplates
        .flatMap(({ templates }) => templates)
        .flatMap(({ inputSettings }) => inputSettings)
        .find(({ key, value }) => key === "containerImageSource" && value.split("@")[0].split(":")[0] === repository);
    if (!image) throw new Error(`No template runs ${repository}.`);
    return imageVersion(image.value);
}

/** The image ships setup/server-bundle/bundle.base.json. */
async function bundleRuntime(component: "containerd" | "runc") {
    const source = JSON.parse(
        await readFile(path.join(process.cwd(), "setup/server-bundle/bundle.base.json"), "utf8"),
    ) as { runtime: Record<string, { version: string }> };
    const pinned = source.runtime[component]?.version;
    if (!pinned) throw new Error(`The Server bundle pins no ${component}.`);
    return pinned;
}

/** The kamal-proxy release fastploy-proxy was forked from, as proxy/NOTICE names it; the image ships the notice. */
async function proxyUpstream() {
    const notice = await readFile(path.join(process.cwd(), "proxy/NOTICE"), "utf8");
    const release = notice.match(/upstream release (v\d+\.\d+\.\d+)/)?.[1];
    if (!release) throw new Error("proxy/NOTICE names no upstream release of kamal-proxy.");
    return release;
}

/**
 * The version of the `postgres` image a Dockerfile builds from, read from the Dockerfile itself: `FROM
 * postgres:18.7-trixie@sha256:…` is 18.7. The image ships both Dockerfiles for this.
 */
async function postgresBuiltFrom(file: string) {
    const dockerfile = await readFile(path.join(process.cwd(), file), "utf8");
    const tag = dockerfile.match(/^FROM\s+postgres:(\S+)/m)?.[1];
    if (!tag) throw new Error(`${file} does not build from the postgres image.`);
    return imageVersion(tag);
}

/** The newest major follows every release, a new major included; each older one its own patches. */
function postgresMajors(): UpstreamDependency[] {
    const newest = POSTGRES_VERSIONS.at(-1)?.major;
    return POSTGRES_VERSIONS.map(({ major, version }) => ({
        id: major === newest ? "postgres" : `postgres-${major}`,
        name: major === newest ? "PostgreSQL" : `PostgreSQL ${major}`,
        group: "Databases",
        purpose: `PostgreSQL ${major} databases, with their extension images`,
        source: postgresReleases,
        pattern: major === newest ? PLAIN_VERSION : new RegExp(String.raw`^(${major}\.\d+)$`),
        pinnedIn: `infra/app-postgres/${major}/Dockerfile, POSTGRES_VERSIONS in src/shared/postgres/postgres-catalog.ts, and the backup runner's client tools`,
        current: () => version,
    }));
}

const postgresReleases: UpstreamSource = {
    kind: "docker",
    repository: "library/postgres",
    notesUrl: (version) => `https://www.postgresql.org/docs/release/${version}/`,
};

export const upstreamDependencies: UpstreamDependency[] = [
    {
        id: "containerd",
        name: "containerd",
        group: "Server runtime",
        purpose: "Runs the containers on every Server",
        source: github("containerd/containerd"),
        pattern: PLAIN_VERSION,
        pinnedIn: "setup/server-bundle/bundle.base.json: runtime.containerd and runtime.containerd-shim-runc-v2",
        current: () => bundleRuntime("containerd"),
    },
    {
        id: "runc",
        name: "runc",
        group: "Server runtime",
        purpose: "Starts each container for containerd",
        source: github("opencontainers/runc"),
        pattern: PLAIN_VERSION,
        pinnedIn: "setup/server-bundle/bundle.base.json: runtime.runc",
        current: () => bundleRuntime("runc"),
    },
    {
        id: "kamal-proxy",
        name: "kamal-proxy",
        group: "Server runtime",
        purpose: "The upstream of fastploy-proxy, which routes web traffic on every Web traffic Server",
        source: { kind: "github", repository: "basecamp/kamal-proxy", tags: true },
        pattern: PLAIN_VERSION,
        pinnedIn: "proxy/NOTICE: merge the upstream release into proxy/ and name it there",
        current: proxyUpstream,
    },
    {
        id: "buildkit",
        name: "BuildKit",
        group: "Builds and registry",
        purpose: "Builds images on Compute",
        source: github("moby/buildkit"),
        pattern: PLAIN_VERSION,
        pinnedIn: "BUILDKIT_IMAGE in src/server/builds/build-workspace.constants.ts",
        current: () => imageVersion(BUILDKIT_IMAGE),
    },
    {
        id: "railpack",
        name: "Railpack",
        group: "Builds and registry",
        purpose: "Builds repositories without a Dockerfile",
        source: github("railwayapp/railpack"),
        pattern: PLAIN_VERSION,
        pinnedIn: "railpackVersion and the Railpack images in src/server/builds/build-script.utils.ts",
        current: () => imageVersion(RAILPACK_FRONTEND_IMAGE),
    },
    {
        id: "registry",
        name: "Distribution registry",
        group: "Builds and registry",
        purpose: "Each Compute's image registry",
        source: github("distribution/distribution"),
        pattern: PLAIN_VERSION,
        pinnedIn: "REGISTRY_IMAGE in src/server/compute/compute-registry.service.ts",
        current: () => imageVersion(REGISTRY_IMAGE),
    },
    ...postgresMajors(),
    {
        id: "mysql",
        name: "MySQL",
        group: "Databases",
        purpose: "The MySQL template, on the long-term support line",
        source: {
            kind: "docker",
            repository: "library/mysql",
            lts: true,
            notesUrl: (version) =>
                `https://dev.mysql.com/doc/relnotes/mysql/${version.split(".").slice(0, 2).join(".")}/en/`,
        },
        pattern: PLAIN_VERSION,
        pinnedIn: "src/shared/templates/databases/mysql.template.ts",
        current: () => templateImage("mysql"),
    },
    {
        id: "mariadb",
        name: "MariaDB",
        group: "Databases",
        purpose: "The MariaDB template, on the long-term support line",
        source: {
            kind: "docker",
            repository: "library/mariadb",
            lts: true,
            notesUrl: (version) => `https://mariadb.com/kb/en/mariadb-${version.replaceAll(".", "-")}-release-notes/`,
        },
        pattern: PLAIN_VERSION,
        pinnedIn: "src/shared/templates/databases/mariadb.template.ts",
        current: () => templateImage("mariadb"),
    },
    {
        id: "mongodb",
        name: "MongoDB",
        group: "Databases",
        purpose: "The MongoDB template, on its major releases",
        source: {
            kind: "docker",
            repository: "library/mongo",
            notesUrl: (version) =>
                `https://www.mongodb.com/docs/manual/release-notes/${version.split(".").slice(0, 2).join(".")}/`,
        },
        // Major releases are x.0; the x.1 to x.3 rapid releases between them are short-lived.
        pattern: /^(\d+\.0\.\d+)$/,
        pinnedIn: "src/shared/templates/databases/mongodb.template.ts",
        current: () => templateImage("mongo"),
    },
    {
        id: "redis",
        name: "Redis",
        group: "Databases",
        purpose: "The Redis template",
        source: github("redis/redis"),
        pattern: PLAIN_VERSION,
        pinnedIn: "src/shared/templates/databases/redis.template.ts",
        current: () => templateImage("redis"),
    },
    {
        id: "clickhouse",
        name: "ClickHouse",
        group: "Databases",
        purpose: "The ClickHouse template, on the long-term support line",
        source: github("ClickHouse/ClickHouse"),
        // Only `-lts` releases: the `-stable` ones between them are supported for three months.
        pattern: /^v?(\d+\.\d+\.\d+\.\d+)(?:-lts)?$/,
        pinnedIn: "src/shared/templates/databases/clickhouse.template.ts",
        current: () => templateImage("clickhouse/clickhouse-server"),
    },
    {
        id: "pgbouncer",
        name: "PgBouncer",
        group: "Databases",
        purpose: "Connection pooling for PostgreSQL",
        source: github("pgbouncer/pgbouncer"),
        pattern: /^(?:pgbouncer_)?(\d+[._]\d+[._]\d+)$/,
        pinnedIn: "PGBOUNCER_IMAGE in src/server/apps/connection-pooler.utils.ts (the PgBouncer image of that release)",
        current: () => imageVersion(PGBOUNCER_IMAGE),
    },
    {
        id: "node",
        name: "Node.js",
        group: "Control plane",
        purpose: "Runs the control plane",
        source: github("nodejs/node"),
        pattern: PLAIN_VERSION,
        pinnedIn: "the base image in Dockerfile and .nvmrc",
        current: () => `v${process.versions.node}`,
    },
    {
        id: "postgres-control-plane",
        name: "PostgreSQL",
        group: "Control plane",
        purpose: "The control plane's database",
        source: postgresReleases,
        pattern: PLAIN_VERSION,
        pinnedIn: "infra/postgres/Dockerfile",
        current: () => postgresBuiltFrom("infra/postgres/Dockerfile"),
    },
];
