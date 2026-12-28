import * as fc from "fast-check";
import { megabytes } from "../model/fastploy-file.model";
import { MAX_FASTPLOY_FILE_BYTES, parseFastployFile, servicesForEnvironment } from "./fastploy-file.utils";

const ref = (inner: string) => ["$", "{{", inner, "}}"].join("");
const STAGING = { slug: "staging", type: "STAGING" };

const example = `# yaml-language-server: $schema=https://app.fastploy.com/schema/v1.json
version: 1
services:
  web:
    port: 3000
    domains: [shop.example.com, shop.example.com/api]
    replicas: 2
    resources: { cpu: 0.5 }
    healthcheck: { path: /health }
    predeploy: yarn prisma migrate deploy
    env:
      DATABASE_URL: ${ref("db.DATABASE_URL")}
      FEATURE_X: true
      WORKERS: 4
    secrets: [STRIPE_SECRET_KEY]
    volumes:
      - { path: /uploads, size: 5GB, shared: true }
    cronJobs:
      nightly-report: { schedule: "0 6 * * *", command: yarn report }
  worker:
    command: yarn worker
    build: { method: dockerfile, dockerfile: apps/worker/Dockerfile, args: { NODE_ENV: production } }
  db:
    database: postgres@18
    volume: 20GB
    backup: { schedule: "0 3 * * *", keep: 14 }
  cache:
    database: redis
environments:
  staging:
    services:
      web: { domains: [staging.shop.example.com], autoscale: { min: 1, max: 3 }, env: { FEATURE_X: "false" } }
`;

describe("parseFastployFile", () => {
    it("reads a complete file and turns literal variables into strings", () => {
        const { file, issues } = parseFastployFile(example);

        expect(issues).toEqual([]);
        expect(Object.keys(file?.services ?? {})).toEqual(["web", "worker", "db", "cache"]);
        expect(file?.services.web.env).toEqual({
            DATABASE_URL: ref("db.DATABASE_URL"),
            FEATURE_X: "true",
            WORKERS: "4",
        });
        expect(file?.services.db).toEqual({
            database: "postgres@18",
            volume: "20GB",
            backup: { schedule: "0 3 * * *", keep: 14 },
        });
    });

    it.each([
        ["version: 2\nservices: { web: { port: 1 } }", "version", 1],
        ["version: 1\nservices: {}", "services", 2],
        ["version: 1\nservices:\n  web:\n    prot: 3000", "services.web", 4],
        ["version: 1\nservices:\n  Web: { port: 1 }", "services.Web", 3],
        ["version: 1\nservices:\n  environment: { port: 1 }", "services.environment", 3],
        ["version: 1\nservices:\n  web:\n    port: 70000", "services.web.port", 4],
        ["version: 1\nservices:\n  web:\n    domains: [not a host]", "services.web.domains[0]", 4],
        ["version: 1\nservices:\n  web:\n    domains: [shop.test/a//b]", "services.web.domains[0]", 4],
        ["version: 1\nservices:\n  db:\n    database: oracle", "services.db.database", 4],
        ["version: 1\nservices:\n  db:\n    database: postgres@16", "services.db.database", 4],
        ["version: 1\nservices:\n  db:\n    database: postgres\n    replicas: 2", "services.db.replicas", 5],
        ["version: 1\nservices:\n  web:\n    volume: 1GB", "services.web.volume", 4],
        ["version: 1\nservices:\n  web:\n    image: nginx\n    database: redis", "services.web", 4],
        ["version: 1\nservices:\n  web:\n    image: ghcr.io/Acme/web:1", "services.web.image", 4],
        ["version: 1\nservices:\n  web:\n    image: 'ghcr.io/acme/web:'", "services.web.image", 4],
        ["version: 1\nservices:\n  web:\n    port: 1\n    ports: [2]", "services.web.ports", 5],
        [
            "version: 1\nservices:\n  web:\n    replicas: 2\n    autoscale: { min: 1, max: 2 }",
            "services.web.autoscale",
            5,
        ],
        ["version: 1\nservices:\n  web:\n    autoscale: { min: 3, max: 2 }", "services.web.autoscale", 4],
        ["version: 1\nservices:\n  web:\n    autoscale: { min: 1, max: 2 }", "services.web.autoscale", 4],
        [
            "version: 1\nservices:\n  web: { resources: { cpu: 1 } }\nenvironments:\n  staging:\n    services:\n      web: { autoscale: { min: 1, max: 2 }, resources: { memory: 1GB } }",
            "environments.staging.services.web.autoscale",
            7,
        ],
        ["version: 1\nservices:\n  web:\n    healthcheck: { path: /h, tcp: 80 }", "services.web.healthcheck", 4],
        ["version: 1\nservices:\n  web:\n    env: { A: 1 }\n    secrets: [A]", "services.web.secrets", 5],
        ["version: 1\nservices:\n  web:\n    build: { root: ../other }", "services.web.build.root", 4],
        [
            "version: 1\nservices:\n  web:\n    cronJobs: { x: { schedule: hourly, command: a } }",
            "services.web.cronJobs.x.schedule",
            4,
        ],
        ["version: 1\nservices:\n  web:\n    volumes: [{ path: data, size: 1GB }]", "services.web.volumes[0].path", 4],
        ["version: 1\nservices:\n  web:\n    resources: { memory: 1G }", "services.web.resources.memory", 4],
        ["version: 1\nservices:\n  web:\n    depends_on: [db]", "services.web.depends_on", 4],
        [
            "version: 1\nservices:\n  web: { port: 1 }\nenvironments:\n  staging:\n    services:\n      api: {}",
            "environments.staging.services.api",
            7,
        ],
        [
            "version: 1\nservices:\n  web: { port: 1 }\nenvironments:\n  staging:\n    services:\n      web: { image: x }",
            "environments.staging.services.web",
            7,
        ],
    ])("refuses %j at %s, line %i", (text, path, line) => {
        const { file, issues } = parseFastployFile(text);
        expect(file).toBeUndefined();
        expect(issues[0]).toMatchObject({ path, line });
    });

    it("names unknown keys and says which database version Fastploy runs", () => {
        expect(parseFastployFile("version: 1\nservices:\n  web:\n    prot: 1\n    hots: 2").issues[0].message).toBe(
            "Unknown keys: prot, hots.",
        );
        expect(parseFastployFile("version: 1\nservices:\n  db: { database: mysql@5.7 }").issues[0].message).toBe(
            "Fastploy runs MySQL 9.7 or MySQL 8.4. Write mysql@9.",
        );
        const accepted = (database: string) =>
            parseFastployFile(`version: 1\nservices:\n  db: { database: ${database} }`).issues;
        // A series, one of its releases, or any version of a major with one series Fastploy runs, so a file written
        // for an earlier series of that major still reads.
        const versions = [
            "mysql@8.4",
            "mysql@8.4.13",
            "mysql@9",
            "mysql@9.4",
            "mariadb@11.8",
            "postgres@19",
            "redis@8.2",
        ];
        for (const database of versions) expect(accepted(database), database).toEqual([]);
    });

    it("refuses a volume type, since every Volume lives on one Server", () => {
        const { file, issues } = parseFastployFile(
            "version: 1\nservices:\n  web:\n    volumes: [{ path: /data, size: 1GB, type: replicated }]",
        );
        expect(file).toBeUndefined();
        expect(issues[0]).toMatchObject({
            path: "services.web.volumes[0].type",
            message: "Volumes have no type: each lives on one Server. Remove type.",
        });
    });

    it("refuses a start command with an unclosed quote", () => {
        const { issues } = parseFastployFile(
            'version: 1\nservices:\n  web:\n    image: nginx\n    command: sh -c "echo',
        );
        expect(issues[0]).toMatchObject({ path: "services.web.command", message: "Close every quote in the command." });
    });

    it("takes the names of the variables a build reads under build.env", () => {
        const { file, issues } = parseFastployFile(
            "version: 1\nservices:\n  web:\n    build: { env: [SENTRY_AUTH_TOKEN, NPM_TOKEN] }",
        );
        expect(issues).toEqual([]);
        expect(file?.services.web.build?.env).toEqual(["SENTRY_AUTH_TOKEN", "NPM_TOKEN"]);
        const invalid = parseFastployFile("version: 1\nservices:\n  web:\n    build: { env: [NPM-TOKEN] }");
        expect(invalid.issues[0]).toMatchObject({
            path: "services.web.build.env[0]",
            message: "Use letters, digits and underscores.",
        });
    });

    it("takes predeploy as a command, or as { command, backup } and nothing else", () => {
        const { file, issues } = parseFastployFile(
            "version: 1\nservices:\n  web:\n    predeploy: { command: yarn migrate, backup: true }",
        );
        expect(issues).toEqual([]);
        expect(file?.services.web.predeploy).toEqual({ command: "yarn migrate", backup: true });
        const unknown = parseFastployFile("version: 1\nservices:\n  web:\n    predeploy: { backup: true }");
        expect(unknown.issues[0]).toMatchObject({ path: "services.web.predeploy" });
    });

    it("reads sizes in MB and refuses a Postgres volume too small for its write-ahead log", () => {
        expect(megabytes("512MB")).toBe(512);
        expect(megabytes("1.5GB")).toBe(1_536);
        expect(megabytes("1tb")).toBe(1_048_576);
        const small = parseFastployFile("version: 1\nservices:\n  db: { database: postgres, volume: 1GB }");
        expect(small.issues[0]).toMatchObject({
            path: "services.db.volume",
            message: "postgres needs a volume of at least 2GB.",
        });
        expect(parseFastployFile("version: 1\nservices:\n  db: { database: postgres@18, volume: 2GB }").issues).toEqual(
            [],
        );
        expect(parseFastployFile("version: 1\nservices:\n  cache: { database: redis, volume: 256MB }").issues).toEqual(
            [],
        );
    });

    it("takes what a Volume may grow to, never less than its size", () => {
        const services = (yaml: string) => parseFastployFile(`version: 1\nservices:\n  ${yaml}`).issues;
        const app = (max: string) => `web: { port: 3000, volumes: [{ path: /data, size: 5GB, max: ${max} }] }`;
        expect(services("db: { database: mysql, volume: 5GB, volumeMax: 5GB }")).toEqual([]);
        expect(services(app("1TB"))).toEqual([]);
        expect(services("db: { database: mysql, volume: 5GB, volumeMax: 4GB }")).toMatchObject([
            { path: "services.db.volumeMax", message: "volumeMax is the size of volume or more." },
        ]);
        expect(services(app("4GB"))).toMatchObject([{ path: "services.web.volumes[0].max" }]);
        expect(services("web: { port: 3000, volumeMax: 4GB }")).toMatchObject([
            { message: "Only databases take volumeMax; use max in volumes for an App." },
        ]);
    });

    it("takes public on databases too, where it opens them to clients outside Fastploy", () => {
        const services = (yaml: string) => parseFastployFile(`version: 1\nservices:\n  ${yaml}`).issues;
        expect(services("db: { database: mysql, public: true }")).toEqual([]);
        expect(services("cache: { database: redis, public: false }")).toEqual([]);
        expect(services("web: { port: 3000, public: false }")).toEqual([]);
    });

    it("runs ClickHouse, backs it up, and keeps it inside its Environment", () => {
        const services = (yaml: string) => parseFastployFile(`version: 1\nservices:\n  ${yaml}`).issues;
        expect(
            services('events: { database: clickhouse@26, volume: 20GB, backup: { schedule: "0 * * * *", keep: 24 } }'),
        ).toEqual([]);
        expect(services("events: { database: clickhouse, public: false }")).toEqual([]);
        expect(services("events: { database: clickhouse, public: true }")[0]).toMatchObject({
            path: "services.events.public",
            message: "clickhouse cannot be public. Services of its Environment reach it by its name.",
        });
        const staging = parseFastployFile(
            "version: 1\nservices:\n  events: { database: clickhouse }\nenvironments:\n  staging:\n    services:\n      events: { public: true }",
        );
        expect(staging.issues[0]).toMatchObject({ path: "environments.staging.services.events.public" });
    });

    it("refuses a backup schedule for Redis, which Fastploy does not back up, and lets it turn backups off", () => {
        const services = (yaml: string) => parseFastployFile(`version: 1\nservices:\n  ${yaml}`).issues;
        expect(services('cache: { database: redis, backup: { schedule: "0 3 * * *", keep: 7 } }')[0]).toMatchObject({
            path: "services.cache.backup",
            message: "Fastploy backs up PostgreSQL, MySQL, MariaDB, MongoDB and ClickHouse, not Redis.",
        });
        expect(services("cache: { database: redis, backup: false }")).toEqual([]);
        expect(services('db: { database: mongodb, backup: { schedule: "0 3 * * *", keep: 7 } }')).toEqual([]);
    });

    it("takes continuous backups on PostgreSQL only, on any Storage Connection", () => {
        const services = (yaml: string) => parseFastployFile(`version: 1\nservices:\n  ${yaml}`).issues;
        const backup = (extra: string) => `backup: { schedule: "0 * * * *", keep: { days: 7 }${extra} }`;
        expect(services(`db: { database: postgres, ${backup(", storage: r2, continuous: true")} }`)).toEqual([]);
        expect(services(`db: { database: postgres, ${backup(", continuous: true")} }`)).toEqual([]);
        expect(services(`db: { database: mysql, ${backup(", storage: r2, continuous: true")} }`)[0].message).toBe(
            "Only PostgreSQL databases take continuous backups.",
        );
    });

    it("lets an Environment change or turn off a database's backups, and nothing else's", () => {
        const file = (environment: string) =>
            parseFastployFile(
                `version: 1\nservices:\n  db: { database: postgres }\n  cache: { database: redis }\n  web: { port: 3000 }\nenvironments:\n  staging:\n    services:\n      ${environment}`,
            );
        const staging = file("db: { backup: false }");
        expect(staging.issues).toEqual([]);
        expect(servicesForEnvironment(staging.file as NonNullable<typeof staging.file>, STAGING).db.backup).toBe(false);
        expect(file('web: { backup: { schedule: "0 3 * * *", keep: 7 } }').issues[0]).toMatchObject({
            path: "environments.staging.services.web.backup",
            message: "Only databases take backup; use volumes for an App.",
        });
        expect(file('cache: { backup: { schedule: "0 3 * * *", keep: 7 } }').issues[0].message).toBe(
            "Fastploy backs up PostgreSQL, MySQL, MariaDB, MongoDB and ClickHouse, not Redis.",
        );
    });

    it("takes a pooler and extensions on PostgreSQL only, and only extensions its image ships", () => {
        const services = (yaml: string) => parseFastployFile(`version: 1\nservices:\n  ${yaml}`).issues;
        expect(services("db: { database: postgres, pooler: { size: 30 }, extensions: [vector, postgis] }")).toEqual([]);
        expect(services("db: { database: postgres, extensions: [vector, timescaledb] }")[0]).toMatchObject({
            path: "services.db.extensions[1]",
            message: "Fastploy's PostgreSQL has no timescaledb extension.",
        });
        expect(services("db: { database: mysql, pooler: true }")[0]).toMatchObject({
            path: "services.db.pooler",
            message: "Only PostgreSQL databases take pooler.",
        });
        expect(services("web: { port: 1, extensions: [vector] }")[0].message).toBe(
            "Only PostgreSQL databases take extensions.",
        );
        expect(services("db: { database: postgres, pooler: { size: 41 } }")[0].path).toMatch(/^services\.db\.pooler/);
    });

    it("protects a service with team login or a password from one of its secrets", () => {
        const services = (yaml: string) => parseFastployFile(`version: 1\nservices:\n  ${yaml}`).issues;
        const password = "{ password: { username: preview, secret: PREVIEW_PASSWORD } }";
        expect(services("web: { port: 3000, protection: team }")).toEqual([]);
        expect(services("web: { port: 3000, protection: none }")).toEqual([]);
        expect(services("web: { port: 3000, protection: false }")).toEqual([]);
        expect(services(`web: { port: 3000, protection: ${password}, secrets: [PREVIEW_PASSWORD] }`)).toEqual([]);
        expect(services(`web: { port: 3000, protection: ${password} }`)[0]).toMatchObject({
            path: "services.web.protection",
            message: "List PREVIEW_PASSWORD in secrets: the password is its value.",
        });
        expect(
            services("web: { protection: { password: { username: a:b, secret: P } }, secrets: [P] }")[0],
        ).toMatchObject({
            path: "services.web.protection.password.username",
            message: "Use up to 64 characters, without spaces or colons.",
        });
        expect(services("web: { protection: { password: { username: a, secret: P, value: x } } }")[0].message).toBe(
            "Unknown key: value.",
        );
        expect(services("web: { protection: everyone }")[0].path).toBe("services.web.protection");
        expect(services("db: { database: postgres, protection: team }")[0]).toMatchObject({
            path: "services.db.protection",
            message: "Databases do not take this key.",
        });
    });

    it("lets an Environment protect a service or turn its protection off, never a database's", () => {
        const file = (environment: string, web = "{ port: 3000, protection: team, secrets: [STAGING_PASSWORD] }") =>
            parseFastployFile(
                `version: 1\nservices:\n  web: ${web}\n  db: { database: postgres }\nenvironments:\n  staging:\n    services:\n      ${environment}`,
            );
        const production = file("web: { protection: none }");
        expect(production.issues).toEqual([]);
        expect(
            servicesForEnvironment(production.file as NonNullable<typeof production.file>, STAGING).web,
        ).toMatchObject({ protection: "none" });
        const staging = "web: { protection: { password: { username: team, secret: STAGING_PASSWORD } } }";
        expect(file(staging).issues).toEqual([]);
        expect(file(staging, "{ port: 3000 }").issues[0]).toMatchObject({
            path: "environments.staging.services.web.protection",
            message: "List STAGING_PASSWORD in secrets: the password is its value.",
        });
        expect(file("db: { protection: team }").issues[0]).toMatchObject({
            path: "environments.staging.services.db.protection",
            message: "Databases do not take this key.",
        });
    });

    it("refuses YAML that could be read two ways", () => {
        const duplicate = parseFastployFile("version: 1\nservices:\n  web: { port: 1 }\n  web: { port: 2 }");
        expect(duplicate.issues[0]).toMatchObject({ line: 4 });
        expect(duplicate.issues[0].message).toMatch(/unique/i);
        expect(parseFastployFile("version: 1\nservices:\n  web: !secret { port: 1 }").issues[0].message).toMatch(
            /tag/i,
        );
        const merge = parseFastployFile("base: &b { port: 1 }\nversion: 1\nservices:\n  web: { <<: *b }");
        expect(merge.issues.map(({ message }) => message)).toEqual(["Unknown key: <<.", "Unknown key: base."]);
        const bomb = `a: &a [x, x, x, x, x, x, x, x, x, x]\nb: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]\nc: [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]\nversion: 1`;
        expect(parseFastployFile(bomb).issues).toEqual([
            { message: "Aliases in fastploy.yaml expand too far.", path: "" },
        ]);
        expect(parseFastployFile("x".repeat(MAX_FASTPLOY_FILE_BYTES + 1)).issues[0].message).toContain("256 KB");
    });

    it.each([
        "sk_live_abc123",
        "ghp_0123456789abcdefghijABCD",
        "AKIAIOSFODNN7EXAMPLE",
        "xoxb-1-2-3",
        "-----BEGIN RSA PRIVATE KEY-----\\nabc",
    ])("refuses the credential-looking literal %s, in services and overrides", (value) => {
        const inService = parseFastployFile(`version: 1\nservices:\n  web:\n    env:\n      KEY: "${value}"`);
        expect(inService.issues[0]).toMatchObject({ path: "services.web.env.KEY", line: 5 });
        expect(inService.issues[0].message).toContain("List it under secrets");
        const inOverride = parseFastployFile(
            `version: 1\nservices:\n  web: { port: 1 }\nenvironments:\n  prod:\n    services:\n      web:\n        env: { KEY: "${value}" }`,
        );
        expect(inOverride.issues[0].path).toBe("environments.prod.services.web.env.KEY");
    });

    it("refuses any literal under a credential's name, but not a reference or an empty value", () => {
        const env = (entries: string) => parseFastployFile(`version: 1\nservices:\n  web:\n    env: { ${entries} }`);
        for (const key of ["DB_PASSWORD", "JWT_SECRET", "DJANGO_SECRET_KEY", "AWS_SECRET_ACCESS_KEY", "private_key"])
            expect(env(`${key}: s3cretvalue`).issues[0]?.path).toBe(`services.web.env.${key}`);
        expect(env(`DB_PASSWORD: "${ref("db.PASSWORD")}", JWT_SECRET: "", TOKEN_TTL: "3600"`).issues).toEqual([]);
    });
});

describe("autoscale", () => {
    const file = (environment: string) =>
        parseFastployFile(
            `version: 1\nservices:\n  web: { autoscale: { min: 1, max: 3 }, resources: { cpu: 0.5 } }\nenvironments:\n  staging:\n    services:\n      web: ${environment}`,
        ).issues;

    it("needs the CPU reservation it aims at, as each Environment runs the service", () => {
        expect(file("{ autoscale: { min: 2, max: 4 } }")).toEqual([]);
        expect(file("{ replicas: 1, resources: { memory: 1GB } }")).toEqual([]);
        expect(file("{ resources: { cpu: 1 } }")).toEqual([]);
        expect(file("{ resources: { memory: 1GB } }")).toEqual([
            expect.objectContaining({
                path: "environments.staging.services.web.autoscale",
                message:
                    "autoscale needs resources.cpu, the CPU each replica reserves: autoscaling aims at a share of it.",
            }),
        ]);
    });
});

describe("an Environment's changes", () => {
    const issues = (override: string) =>
        parseFastployFile(
            `version: 1\nservices:\n  web: { secrets: [API_TOKEN] }\n  db: { database: postgres }\nenvironments:\n  staging:\n    services:\n      ${override}`,
        ).issues.map(({ path, message }) => `${path}: ${message}`);

    it("takes replicas or autoscale, never both", () => {
        expect(issues("web: { replicas: 2, autoscale: { min: 1, max: 3 }, resources: { cpu: 1 } }")).toEqual([
            "environments.staging.services.web.autoscale: Use replicas or autoscale, not both.",
        ]);
    });

    it("keeps from a database what only Apps take", () => {
        expect(issues("db: { replicas: 2, domains: [db.example.com], protection: team }")).toEqual(
            ["domains", "protection", "replicas"].map(
                (key) => `environments.staging.services.db.${key}: Databases do not take this key.`,
            ),
        );
        expect(issues("db: { resources: { memory: 1GB } }")).toEqual([]);
    });

    it("never sets one of the service's secrets as a literal", () => {
        expect(issues('web: { env: { API_TOKEN: "" } }')).toEqual([
            "environments.staging.services.web.env: API_TOKEN is in the service's secrets. A variable is either a literal in env or a secret.",
        ]);
    });
});

describe("services of a file", () => {
    const issues = (services: string) =>
        parseFastployFile(`version: 1\nservices:\n${services}`).issues.map(
            ({ path, message }) => `${path}: ${message}`,
        );

    it("cannot wait for each other in a circle", () => {
        expect(issues("  web: { depends_on: [api] }\n  api: { depends_on: [web] }")).toEqual([
            "services.web.depends_on: These services wait for each other: web → api → web. Remove one depends_on.",
        ]);
        expect(
            issues("  web: { depends_on: [api, db] }\n  api: { depends_on: [db] }\n  db: { database: redis }"),
        ).toEqual([]);
    });

    it("give a database no port, since its engine listens on its own", () => {
        expect(issues("  db: { database: postgres, port: 6000 }")).toEqual([
            "services.db.port: Databases do not take this key.",
        ]);
    });
});

describe("servicesForEnvironment", () => {
    const file = parseFastployFile(example).file;
    if (!file) throw new Error("example must parse");

    it("applies an Environment's overrides, merging env and replacing scale", () => {
        const staging = servicesForEnvironment(file, STAGING);
        expect(staging.web.domains).toEqual(["staging.shop.example.com"]);
        expect(staging.web.autoscale).toEqual({ min: 1, max: 3 });
        expect(staging.web.replicas).toBeUndefined();
        expect(staging.web.env).toMatchObject({ FEATURE_X: "false", WORKERS: "4" });
        expect(staging.db).toBe(file.services.db);
    });

    it("leaves services as written for an Environment without overrides", () => {
        expect(servicesForEnvironment(file, { slug: "production", type: "PRODUCTION" })).toEqual(file.services);
        const replicas = parseFastployFile(
            "version: 1\nservices:\n  web: { autoscale: { min: 1, max: 2 }, resources: { cpu: 1 } }\nenvironments:\n  dev:\n    services:\n      web: { replicas: 1 }",
        ).file;
        expect(replicas && servicesForEnvironment(replicas, { slug: "dev", type: "DEVELOPMENT" }).web).toEqual({
            replicas: 1,
            resources: { cpu: 1 },
        });
    });

    it("leaves hostnames on the Organization's domains and backups out of an Environment Preview", () => {
        const preview = servicesForEnvironment(file, { slug: "staging", type: "PREVIEW" });
        expect(preview.web.domains).toBeUndefined();
        expect(preview.web.env).toMatchObject({ FEATURE_X: "false" });
        expect(preview.db.backup).toBeUndefined();
        expect(file.services.web.domains).toBeDefined();
    });

    it("puts every App of an Environment Preview behind Team login, whatever the file sets", () => {
        const read = parseFastployFile(
            "version: 1\nservices:\n  web: { port: 3000 }\n  site: { port: 80, protection: none }\n  shop: { port: 80, secrets: [GATE], protection: { password: { username: a, secret: GATE } } }\n  db: { database: postgres }",
        ).file;
        if (!read) throw new Error("the file must parse");
        const preview = servicesForEnvironment(read, { slug: "pr-12", type: "PREVIEW" });
        expect([preview.web, preview.site, preview.shop].map(({ protection }) => protection)).toEqual([
            "team",
            "team",
            "team",
        ]);
        expect(preview.db).not.toHaveProperty("protection");
        expect(servicesForEnvironment(read, STAGING).web).not.toHaveProperty("protection");
    });
});

describe("fastployFileJsonSchema", () => {
    it("describes the file's keys strictly, with its URL", async () => {
        const { fastployFileJsonSchema } = await import("./fastploy-file.utils");
        const schema = fastployFileJsonSchema("https://app.fastploy.test/schema/v1.json");
        expect(schema).toMatchObject({ $id: "https://app.fastploy.test/schema/v1.json", title: "fastploy.yaml" });
        expect(schema.required).toEqual(["version", "services"]);
        expect(schema.additionalProperties).toBe(false);
        const service = JSON.stringify(schema.properties);
        for (const key of ["database", "domains", "secrets", "healthcheck", "cronJobs", "depends_on"])
            expect(service).toContain(key);
    });
});

describe("traffic", () => {
    const services = (yaml: string) => parseFastployFile(`version: 1\nservices:\n  ${yaml}`).issues;

    it("takes a rate limit, allowed addresses and security headers, normalizing the addresses", () => {
        expect(
            services(
                "web: { port: 3000, traffic: { rateLimit: { average: 10, per: minute, burst: 5, concurrent: 2 }, allow: ['::ffff:203.0.113.7', 2001:db8::/32], securityHeaders: true } }",
            ),
        ).toEqual([]);
        expect(services("web: { port: 3000, traffic: { rateLimit: normal } }")).toEqual([]);
        const parsed = parseFastployFile(
            "version: 1\nservices:\n  web: { traffic: { allow: ['::ffff:203.0.113.7'] } }",
        );
        expect(parsed.file?.services.web.traffic?.allow).toEqual(["203.0.113.7"]);
    });

    it("refuses addresses that are not ones, unknown keys, and anything but allow on a database", () => {
        expect(services("web: { traffic: { allow: [office] } }")[0]).toMatchObject({
            path: "services.web.traffic.allow",
            message: expect.stringMatching(/^office is not an IPv4 or IPv6 address/),
        });
        expect(services("web: { traffic: { rateLimit: { average: 0 } } }")[0].path).toMatch(/^services\.web\.traffic/);
        expect(services("web: { traffic: { maxRequestSize: 10MB } }")[0].message).toBe("Unknown key: maxRequestSize.");
        expect(services("db: { database: postgres, traffic: { allow: [203.0.113.7] } }")).toEqual([]);
        expect(services("db: { database: postgres, traffic: { rateLimit: strict } }")[0]).toMatchObject({
            path: "services.db.traffic",
            message: "Databases take only traffic.allow, not traffic.rateLimit.",
        });
        const override = parseFastployFile(
            "version: 1\nservices:\n  db: { database: postgres }\nenvironments:\n  staging:\n    services:\n      db: { traffic: { securityHeaders: true } }",
        ).issues;
        expect(override[0]).toMatchObject({
            path: "environments.staging.services.db.traffic",
            message: "Databases take only traffic.allow, not traffic.securityHeaders.",
        });
    });
});

describe("expose", () => {
    const issues = (yaml: string) => parseFastployFile(`version: 1\nservices:\n${yaml}`).issues;

    it("publishes a WebRTC media server and a QUIC relay, TCP and UDP on one number", () => {
        const parsed = parseFastployFile(`version: 1
services:
  media:
    image: ghcr.io/acme/sfu
    ports: [7880, { port: 30882, protocol: udp }]
    expose:
      - { port: 30882, public: 30882, protocol: udp, keepClientAddress: true }
  relay:
    image: ghcr.io/acme/relay
    ports: [30443, { port: 30443, protocol: udp }]
    expose:
      - { port: 30443, public: 30443 }
      - { port: 30443, public: 30443, protocol: udp }
`);
        expect(parsed.issues).toEqual([]);
        expect(parsed.file?.services.media.expose).toEqual([
            { port: 30882, public: 30882, protocol: "udp", keepClientAddress: true },
        ]);
    });

    it("takes public ports from 1024 to 65535 but Fastploy's own, or none for a free one", () => {
        expect(issues("  web: { port: 80, expose: [{ port: 80, public: 1023 }] }")[0]).toMatchObject({
            path: "services.web.expose[0].public",
            message: "Public port must be between 1024 and 65535.",
        });
        expect(issues("  web: { port: 80, expose: [{ port: 80, public: 65536 }] }")[0].path).toBe(
            "services.web.expose[0].public",
        );
        expect(issues("  web: { port: 80, expose: [{ port: 80, public: 30080.5 }] }")).toHaveLength(1);
        expect(issues("  web: { port: 80, expose: [{ port: 80, public: 6543 }] }")[0].message).toContain(
            "Public port 6543 is one of Fastploy's own",
        );
        expect(issues("  web: { port: 80, expose: [{ port: 80, public: 1024 }, { port: 80 }] }")).toEqual([]);
    });

    it("exposes only a port the service listens on with that protocol", () => {
        expect(issues("  web: { port: 80, expose: [{ port: 8080, public: 30080 }] }")[0]).toMatchObject({
            path: "services.web.expose[0].port",
            message: "8080/tcp is not one of the service's ports. Add it to port or ports, or expose one of 80/tcp.",
        });
        expect(issues("  web: { port: 80, expose: [{ port: 80, public: 30080, protocol: udp }] }")[0]).toMatchObject({
            path: "services.web.expose[0].port",
            message: "80/udp is not one of the service's ports. Add it to port or ports, or expose one of 80/tcp.",
        });
        expect(issues("  web: { image: nginx, expose: [{ port: 80, public: 30080 }] }")[0].message).toBe(
            "80/tcp is not one of the service's ports. Add it to port or ports, or expose one of its ports.",
        );
    });

    it("refuses a public port listed twice for one protocol, or published by two services over any protocol", () => {
        expect(
            issues("  web: { port: 80, expose: [{ port: 80, public: 30080 }, { port: 80, public: 30080 }] }")[0],
        ).toMatchObject({ path: "services.web.expose[1].public", message: "Public port 30080/tcp is listed twice." });
        // One service owns a number, whatever the protocol.
        expect(
            issues(
                "  web: { port: 80, expose: [{ port: 80, public: 30080 }] }\n  dns: { ports: [{ port: 53, protocol: udp }], expose: [{ port: 53, public: 30080, protocol: udp }] }",
            )[0],
        ).toMatchObject({
            path: "services.dns.expose[0].public",
            message:
                "web publishes 30080 too. A public port belongs to one service, which may publish it over tcp and udp both.",
        });
    });

    it("lets TCP and UDP of one public port keep the client's address or not on their own", () => {
        expect(
            issues(
                "  relay: { ports: [443, { port: 443, protocol: udp }], expose: [{ port: 443, public: 30443 }, { port: 443, public: 30443, protocol: udp, keepClientAddress: true }] }",
            ),
        ).toEqual([]);
    });

    it("leaves databases to public access", () => {
        expect(issues("  db: { database: postgres, expose: [{ port: 5432, public: 30432 }] }")[0]).toMatchObject({
            path: "services.db.expose",
            message: "Databases do not take expose; public: true opens them to clients outside Fastploy.",
        });
    });

    it("lets an Environment publish other ports, checked like the service's own", () => {
        const file = (environments: string) =>
            parseFastployFile(
                `version: 1\nservices:\n  web: { port: 80, expose: [{ port: 80, public: 30080 }] }\n  api: { port: 81 }\nenvironments:\n  staging:\n    services:\n${environments}`,
            );
        const moved = file("      web: { expose: [{ port: 80, public: 30180 }] }");
        expect(moved.issues).toEqual([]);
        expect(servicesForEnvironment(moved.file as NonNullable<typeof moved.file>, STAGING).web.expose).toEqual([
            { port: 80, public: 30180 },
        ]);
        expect(file("      web: { expose: [{ port: 81, public: 30180 }] }").issues[0].path).toBe(
            "environments.staging.services.web.expose[0].port",
        );
        expect(file("      api: { expose: [{ port: 81, public: 30080 }] }").issues[0]).toMatchObject({
            path: "environments.staging.services.api.expose[0].public",
            message:
                "web publishes 30080 too. A public port belongs to one service, which may publish it over tcp and udp both.",
        });
    });

    it("leaves public ports out of an Environment Preview, which shares the Compute", () => {
        const parsed = parseFastployFile(
            "version: 1\nservices:\n  web: { port: 80, expose: [{ port: 80, public: 30080 }] }",
        );
        const preview = servicesForEnvironment(parsed.file as NonNullable<typeof parsed.file>, {
            slug: "pr-1",
            type: "PREVIEW",
        });
        expect(preview.web.expose).toBeUndefined();
    });
});

describe("parseFastployFile properties", () => {
    /** YAML-shaped text: keys, indentation, lists, anchors and flow syntax, mixed with arbitrary characters. */
    const yamlish = fc
        .array(
            fc.oneof(
                fc.constantFrom(
                    "version: 1\n",
                    "services:\n",
                    "  web:\n",
                    "    port: ",
                    "- ",
                    "&a ",
                    "*a",
                    "{",
                    "}",
                    "[",
                    "]",
                ),
                fc.constantFrom(": ", "\n", "  ", "'", '"', "#", "!!str ", "<<: *a\n", "image: nginx\n", "3000"),
                fc.string({ maxLength: 8 }),
            ),
            { maxLength: 25 },
        )
        .map((parts) => parts.join(""));

    it("returns the file or its issues, never both and never an exception, for any text", async () => {
        await fc.assert(
            fc.property(fc.oneof(yamlish, fc.string()), (text) => {
                const { file, issues } = parseFastployFile(text);
                expect(file === undefined).toBe(issues.length > 0);
                for (const issue of issues) expect(issue.message).not.toBe("");
            }),
        );
    });
});
