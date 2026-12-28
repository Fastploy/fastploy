import * as z from "zod";
import { databaseTemplates } from "../templates/all.templates";
import { databaseVersionsOf, fileVersionText, findFileVersion, versionRefusal } from "../templates/database-versions";
import { isCommandLine } from "../utils/command-words.utils";
import { cronScheduleError } from "../utils/cron-schedule.utils";
import { parseImageReference } from "../utils/image-reference.utils";
import { dependencyCycle } from "../utils/stack-dependency.utils";
import { isDockerStage, isRepositoryPath } from "./app-build-config.model";
import { hostnameZodModel, pathPrefixZodModel } from "./app-domain.model";
import type { AppTemplateModel } from "./app-template.model";
import { DATABASE_BACKUP_APP_TYPES } from "./backup-policy-edit.model";
import { MAX_CONNECTION_POOL_SIZE, OFFERED_POSTGRES_EXTENSIONS } from "./postgres-database.model";
import { PUBLIC_DATABASE_TYPES } from "./public-database.model";
import { publicPortProblem } from "./public-port-edit.model";
import { allowedAddressesZodModel } from "./traffic-protection.model";

/**
 * fastploy.yaml, version 1: an application's services, databases, domains, Volumes, cron jobs and backups, and
 * the variable names each service needs. The server validates with this model, the CLI validates offline
 * with the same one, and the published JSON Schema is generated from it.
 */
const FASTPLOY_FILE_VERSION = 1;

export const DEFAULT_FILE_PATH = "fastploy.yaml";

/** App names and private domains: a DNS label of at most 40 characters that starts with a letter. */
export const serviceNamePattern = /^[a-z](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const serviceName = z
    .string()
    .regex(
        serviceNamePattern,
        "Use lowercase letters, digits and hyphens, start with a letter, and keep it to 40 characters.",
    )
    .refine((name) => name !== "environment", "`environment` is reserved for references to shared variables.");

const variableName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Use letters, digits and underscores.");
const repositoryPath = (what: string) =>
    z.string().trim().min(1).refine(isRepositoryPath, `${what} must stay inside the repository.`);
const port = z.number().int().min(1).max(65_535);
const cron = z
    .string()
    .trim()
    .superRefine((value, context) => {
        const error = cronScheduleError(value);
        if (error) context.addIssue({ code: "custom", message: `${error} Schedules run in UTC.` });
    });

/** A size such as `512MB`, `20GB` or `1TB`, stored in MB. */
export const sizePattern = /^(\d+(?:\.\d+)?)\s*(MB|GB|TB)$/i;
const size = z.string().trim().regex(sizePattern, 'Write sizes like "512MB" or "20GB".');

/** A size in MB as the file writes it: 4GB, or 512MB. */
export const sizeText = (megabytes: number) => (megabytes % 1_024 === 0 ? `${megabytes / 1_024}GB` : `${megabytes}MB`);

export function megabytes(size: string): number {
    const [, amount, unit] = sizePattern.exec(size) ?? [];
    const factor = { MB: 1, GB: 1_024, TB: 1_024 * 1_024 }[unit?.toUpperCase() as "MB" | "GB" | "TB"] ?? 1;
    return Math.round(Number(amount) * factor);
}

/** Names whose literal value is a credential whatever it looks like, unless it references one Fastploy keeps. */
export const CREDENTIAL_NAME_SUFFIXES = [
    "PASSWORD",
    "PASSWD",
    "SECRET",
    "SECRET_KEY",
    "SECRET_ACCESS_KEY",
    "PRIVATE_KEY",
    "TOKEN",
    "API_KEY",
] as const;
/** "PASSWORD, PASSWD, … or API_KEY", as the reference lists them. */
export const credentialNameSuffixesText = new Intl.ListFormat("en", { type: "disjunction" })
    .format(CREDENTIAL_NAME_SUFFIXES)
    .replace(", or ", " or ");

/** Engines Fastploy runs from its database templates, by the name fastploy.yaml gives them. */
export const databaseEngines = {
    postgres: { appType: "POSTGRES" },
    mysql: { appType: "MYSQL" },
    mariadb: { appType: "MARIADB" },
    mongodb: { appType: "MONGODB" },
    clickhouse: { appType: "CLICKHOUSE" },
    redis: { appType: "REDIS" },
} as const;
export type DatabaseEngine = keyof typeof databaseEngines;

/** The template a database of the file is made from, by its engine as `database` names it. */
export function engineTemplate(database: string | undefined): AppTemplateModel | undefined {
    const engine = databaseEngines[database?.split("@")[0] as DatabaseEngine];
    return engine && databaseTemplates.find(({ templates }) => templates[0]?.appModel.appType === engine.appType);
}

const database = z
    .string()
    .regex(/^[a-z]+(@\d+(\.\d+)*)?$/, 'Write a database as "postgres" or "postgres@18".')
    .superRefine((value, context) => {
        const [engine, version] = value.split("@");
        const template = engineTemplate(value);
        if (!template)
            context.addIssue({
                code: "custom",
                message: `Choose one of ${Object.keys(databaseEngines).join(", ")}.`,
            });
        else if (version && !findFileVersion(template, version))
            context.addIssue({
                code: "custom",
                message: `${versionRefusal(template)} Write ${engine}@${fileVersionText(template, databaseVersionsOf(template)[0]?.value ?? "")}.`,
            });
    });

/** An App domain: a hostname, optionally followed by a path prefix, like `shop.example.com/api`. */
const appDomain = z.string().superRefine((value, context) => {
    const slash = value.indexOf("/");
    const hostname = hostnameZodModel.safeParse(slash < 0 ? value : value.slice(0, slash));
    const path = pathPrefixZodModel.safeParse(slash < 0 ? "/" : value.slice(slash));
    const issue = hostname.error?.issues[0] ?? path.error?.issues[0];
    if (issue) context.addIssue({ code: "custom", message: issue.message });
});

const build = z.strictObject({
    method: z.enum(["auto", "dockerfile", "railpack"]).optional(),
    root: repositoryPath("root").optional(),
    dockerfile: repositoryPath("dockerfile").optional(),
    context: repositoryPath("context").optional(),
    target: z.string().refine(isDockerStage, "Enter a Dockerfile stage name.").optional(),
    args: z.record(variableName, z.string()).optional(),
    env: z.array(variableName).max(500).optional(),
});

const healthcheck = z
    .strictObject({
        path: z.string().startsWith("/", "HTTP health check paths start with /.").optional(),
        port: port.optional(),
        tcp: port.optional(),
        command: z.array(z.string()).min(1).optional(),
        interval: z.number().int().min(1).max(3_600).optional(),
        timeout: z.number().int().min(1).max(3_600).optional(),
        retries: z.number().int().min(1).max(100).optional(),
        startPeriod: z.number().int().min(0).max(3_600).optional(),
    })
    .refine(
        (check) => [check.path, check.tcp, check.command].filter((kind) => kind !== undefined).length === 1,
        "Give exactly one of path (HTTP), tcp or command.",
    );

const volume = z.strictObject({
    path: z.string().startsWith("/", "Mount paths start with /."),
    size,
    max: size.optional(),
    type: z.never({ error: "Volumes have no type: each lives on one Server. Remove type." }).optional(),
    shared: z.boolean().optional(),
});

const backup = z.strictObject({
    schedule: cron,
    keep: z.union([z.number().int().min(1).max(10_000), z.strictObject({ days: z.number().int().min(1).max(3_650) })]),
    storage: z.string().min(1).optional(),
    continuous: z.boolean().optional(),
});
type FileBackup = z.infer<typeof backup>;

/** An App port published on every entrance's public address; without `public`, Fastploy picks a free number. */
const exposure = z.strictObject({
    port,
    public: z
        .number()
        .int()
        .superRefine((value, context) => {
            const problem = publicPortProblem(value);
            if (problem) context.addIssue({ code: "custom", message: problem });
        })
        .optional(),
    protocol: z.enum(["tcp", "udp"]).optional(),
    keepClientAddress: z.boolean().optional(),
});
type FileExposure = z.infer<typeof exposure>;

/** A command a Task runs with sh -c: a cron job's, or the pre-deploy step's. */
const taskCommand = z.string().trim().min(1).max(4_000);

const job = z.strictObject({
    schedule: cron,
    command: taskCommand,
    timeout: z.number().int().min(1).max(1_440).optional(),
    enabled: z.boolean().optional(),
});

/** PgBouncer in front of PostgreSQL: on with the default pool size, or with a size of its own. */
export const DEFAULT_POOL_SIZE = 20;
const pooler = z.union([z.boolean(), z.strictObject({ size: z.number().int().min(1).max(MAX_CONNECTION_POOL_SIZE) })]);

const extension = z.string().superRefine((name, context) => {
    if (!OFFERED_POSTGRES_EXTENSIONS.includes(name))
        context.addIssue({ code: "custom", message: `Fastploy's PostgreSQL has no ${name} extension.` });
});

const variableValue = z.union([z.string(), z.number(), z.boolean()]).transform(String);

/** Who reaches a service's hostnames: signed-in members, a password from a secret, or anyone. */
const protection = z.union([
    z.enum(["team", "none"]),
    z.literal(false),
    z.strictObject({
        password: z.strictObject({
            username: z.string().regex(/^[^\s:]{1,64}$/, "Use up to 64 characters, without spaces or colons."),
            secret: variableName,
        }),
    }),
]);
type FileProtection = z.infer<typeof protection>;

const requests = z.number().int().min(1).max(100_000);

/** Traffic protection: a rate limit per visitor, allowed addresses and security headers. */
const traffic = z.strictObject({
    rateLimit: z
        .union([
            z.enum(["off", "normal", "strict"]),
            z.literal(false),
            z.strictObject({
                average: requests,
                per: z.enum(["second", "minute"]).optional(),
                burst: requests.optional(),
                concurrent: z.number().int().min(1).max(10_000).optional(),
            }),
        ])
        .optional(),
    allow: allowedAddressesZodModel.optional(),
    securityHeaders: z.boolean().optional(),
});
type FileTraffic = z.infer<typeof traffic>;

const serviceShape = {
    build: build
        .optional()
        .describe(
            "How to build the repository: method (auto, dockerfile or railpack), root (the service's folder; dockerfile and context are read inside it), dockerfile, context and target, build args, and env: the names of variables the build reads, from env, secrets or references. Builds read only those and names starting with NEXT_PUBLIC_, VITE_, PUBLIC_, NUXT_PUBLIC_, EXPO_PUBLIC_, REACT_APP_, GATSBY_ or RAILPACK_; every other variable reaches the service only when it runs. Without args or env, what the dashboard set stays. Without build, image or database, the repository builds automatically.",
        ),
    image: z
        .string()
        .trim()
        .refine(
            (value) => parseImageReference(value) !== undefined,
            "Write an image as its repository, with an optional :tag or @sha256: digest, such as ghcr.io/acme/web.",
        )
        .optional()
        .describe(
            "An image to run instead of building the repository, such as ghcr.io/acme/web, or ghcr.io/acme/web:1.2 for a default tag (latest without one). fastploy deploy --image web=TAG deploys the tag CI pushed, and the service keeps it until this value changes.",
        ),
    registry: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
            "The Registry connection, by name, that pulls image. Without it, the connection whose host and owner match the image most closely pulls it, the oldest first.",
        ),
    database: database
        .optional()
        .describe(
            "A database from Fastploy's template with generated credentials: postgres, mysql, mariadb, mongodb, clickhouse or redis, optionally with its version, such as postgres@18 or mysql@8. Without one, the recommended version.",
        ),
    command: z
        .union([
            z.string().trim().min(1).refine(isCommandLine, "Close every quote in the command."),
            z.array(z.string()).min(1),
        ])
        .optional()
        .describe(
            'The start command, as a line split like a shell splits it (sh -c "yarn migrate && yarn start") or an exec array ([sh, -c, ...]).',
        ),
    args: z.array(z.string()).optional().describe("Arguments for the start command."),
    port: port.optional().describe("The port the service listens on."),
    ports: z
        .array(z.union([port, z.strictObject({ port, protocol: z.enum(["tcp", "udp"]).optional() })]))
        .optional()
        .describe("Several ports, as numbers or { port, protocol: udp }."),
    domains: z
        .array(appDomain)
        .max(50)
        .optional()
        .describe(
            "Custom domains and path prefixes that reach the first TCP port, such as shop.example.com/api. The domain must be one of the Organization's, pointing at the Environment's Compute; https://app.fastploy.com/docs/domains lists its DNS records.",
        ),
    expose: z
        .array(exposure)
        .max(50)
        .optional()
        .describe(
            "TCP/UDP ports published on every Server's public address, for traffic that is not HTTP, such as WebRTC media or QUIC: port, one of the service's ports with the same protocol; public, optional: a free number from 1024 to 65535 other than 22, 53, 80, 443, 5432, 6379, 6543, 27017 and 51820, which belongs to one service, over tcp, udp or both; without it Fastploy picks a free one from 10000 and keeps it; protocol, tcp (default) or udp; and keepClientAddress: true so the service sees each client's own address, which makes it answer only on the Servers running one of its replicas. The firewall opens each one; traffic.allow limits who reaches it while the Compute's lockdown is on. An App that tells clients its port must listen on the public number too. Without expose, the dashboard keeps the ports it set; with it, the file sets them all.",
        ),
    public: z
        .boolean()
        .optional()
        .describe(
            "A web service: false gives it no generated domain, and applying removes one it has, so a service without domains stays private. Without public, a generated domain stays once assigned. A database: true opens it to clients outside Fastploy, over TLS only, and false closes it again.",
        ),
    protection: protection
        .optional()
        .describe(
            "Who reaches the service's domains: team, only people signed in to Fastploy who can see the App; { password: { username, secret } }, a username and the value of a secret listed in secrets; or none (also false), anyone, which in an Environment turns off the service's protection. An Environment Preview always uses team.",
        ),
    traffic: traffic
        .optional()
        .describe(
            "Traffic protection on the service's domains, checked on each Web traffic Server before protection and the App: rateLimit (off, normal, strict, or { average, per: second or minute, burst, concurrent }) per visitor, each Server counting on its own, answering 429; allow, the only IPv4 or IPv6 addresses and ranges that may connect besides the Compute's own Apps and Servers, answering 403 to others, which for a database limits public access, and for any service its TCP/UDP ports while the Compute's lockdown is on; and securityHeaders: true for HSTS, nosniff, a strict referrer and same-origin framing. Databases take only allow. Without traffic, what the dashboard set stays; with it, every key it leaves out is off, so traffic: {} turns everything off.",
        ),
    replicas: z.number().int().min(1).max(100).optional().describe("A fixed number of replicas."),
    autoscale: z
        .strictObject({
            min: z.number().int().min(1).max(100),
            max: z.number().int().min(1).max(100),
            cpu: z.number().int().min(1).max(100).optional(),
        })
        .refine((scale) => scale.max >= scale.min, "max must be at least min.")
        .optional()
        .describe(
            "Replicas between min and max, scaled on CPU; cpu is the target percentage (70) of resources.cpu, which autoscale needs.",
        ),
    resources: z
        .strictObject({
            cpu: z.number().positive().max(256).optional(),
            memory: size.optional(),
            cpuLimit: z.number().positive().max(256).optional(),
            memoryLimit: size.optional(),
        })
        .optional()
        .describe(
            "cpu (cores, 0.5) and memory (512MB) reserve that much on a Server; cpuLimit and memoryLimit cap what the service may use. Without memoryLimit it may use all free memory.",
        ),
    healthcheck: healthcheck
        .optional()
        .describe(
            "{ path, port } for HTTP, { tcp: port }, or { command: [...] }, with interval (15), timeout (5) and startPeriod (0) in seconds, and retries (3). Without port, path uses the service's first port, or 80. During startPeriod the check runs every 5 seconds and its failures don't count: the service is ready as soon as one passes.",
        ),
    predeploy: z
        .union([taskCommand, z.strictObject({ command: taskCommand, backup: z.boolean().optional() })])
        .optional()
        .describe(
            "A command that runs in the new image before each rollout, such as database migrations. It may take 30 minutes. { command, backup: true } backs up every database the reference variables first and waits for each Backup; a failed Backup fails the deployment before the command runs.",
        ),
    env: z
        .record(variableName, variableValue)
        .optional()
        .describe(
            `Literal variables and references such as \${{db.DATABASE_URL}}. A literal that looks like a credential (such as a URL with a password), or any literal under a name ending in ${credentialNameSuffixesText}, is refused; list it in secrets.`,
        ),
    secrets: z
        .array(variableName)
        .max(200)
        .optional()
        .describe(
            "Names of variables whose values never appear in the file. A person sets them in Fastploy or Zeeli Vault.",
        ),
    volume: size
        .optional()
        .describe(
            "The size a database's data Volume starts with, 2GB without it. It grows by itself before it is full, while its Server has room, and never shrinks. A size its Server has no room for is refused.",
        ),
    volumeMax: size
        .optional()
        .describe(
            "What a database's data Volume may grow to by itself: 100GB unless the file or the dashboard says otherwise. The same as volume, it never grows.",
        ),
    server: z
        .string()
        .trim()
        .min(1)
        .max(253)
        .optional()
        .describe(
            "A database's Server, by name, one of its Compute's with the Databases role. Without it, Fastploy chooses. It is read when the database is created; Move in the dashboard changes it later, and previews ignore it.",
        ),
    volumes: z
        .array(volume)
        .max(20)
        .optional()
        .describe(
            "An App's Volumes: path, the size each starts with, max for what it may grow to by itself (100GB without it), and shared when several Replicas mount it. A Volume lives on one Server, where every Replica that mounts it runs, and keeps the sharing it was created with.",
        ),
    backup: z
        .union([backup, z.literal(false)])
        .optional()
        .describe(
            "A database's backups: schedule, a UTC cron schedule; keep, which is required: how many to keep, such as 14, or for how long, such as { days: 30 }; and storage, a Storage Connection by name, Fastploy Backups unless named. continuous: true sets PostgreSQL's continuous schedule and leaves the daily one as it is: it streams the database's changes as they happen, so it restores to any second, and the schedule takes its base backups. Without backup, Production databases other than Redis are backed up daily to Fastploy Backups. Production PostgreSQL from 17 on gets a continuous schedule by default beside any daily one; false turns every schedule off.",
        ),
    pooler: pooler
        .optional()
        .describe(
            `PostgreSQL only: PgBouncer in front of the database, as true or { size: 30 }, the database connections it keeps open (${DEFAULT_POOL_SIZE} unless set). Services connect through it with \${{db.POOLED_URL}}.`,
        ),
    extensions: z
        .array(extension)
        .max(50)
        .optional()
        .describe(
            "PostgreSQL only: extensions to create before the services that reference the database deploy, such as [vector, postgis]. Removing one from the list leaves it in the database.",
        ),
    cronJobs: z
        .record(z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/, "Use lowercase letters, digits and hyphens."), job)
        .optional()
        .describe(
            "Cron jobs by name: a five-field UTC cron schedule, a command, a timeout in minutes (60), enabled. fastploy cron SERVICE and fastploy cron runs SERVICE show their runs of the last 7 days.",
        ),
    depends_on: z
        .array(serviceName)
        .optional()
        .describe(
            "Services that deploy before this one. References already imply this order. Services cannot wait for each other in a circle.",
        ),
};

/** Keys only an App built from source or from an image may have. A database's engine listens on a port of its own. */
const appOnlyKeys = [
    "build",
    "command",
    "args",
    "port",
    "ports",
    "domains",
    "protection",
    "replicas",
    "autoscale",
    "predeploy",
    "cronJobs",
] as const;

/** Those an Environment may change. */
const overridableAppOnlyKeys = ["domains", "protection", "replicas", "autoscale"] as const;

const serviceObject = z.strictObject(serviceShape);

/**
 * Only an engine's own floor, such as PostgreSQL's for its write-ahead log: a database that runs keeps the Volume it
 * has, and creating one from the file holds it to every engine's floor.
 */
const minimumVolume = (database?: string) => engineTemplate(database)?.minimumVolumeSize;

/** What is wrong with a service's `backup`, by the database it belongs to; an Environment's too. */
function backupIssues(database: string | undefined, wanted: FileBackup | false | undefined): string[] {
    if (wanted === undefined) return [];
    if (database === undefined) return ["Only databases take backup; use volumes for an App."];
    if (!wanted) return [];
    if (!takesBackups(database))
        return ["Fastploy backs up PostgreSQL, MySQL, MariaDB, MongoDB and ClickHouse, not Redis."];
    if (!wanted.continuous) return [];
    return database.split("@")[0] === "postgres" ? [] : ["Only PostgreSQL databases take continuous backups."];
}

/** Whether Fastploy backs a database of the file up, by its engine as `database` names it. */
export function takesBackups(database?: string): boolean {
    const engine = databaseEngines[database?.split("@")[0] as DatabaseEngine];
    return Boolean(engine) && DATABASE_BACKUP_APP_TYPES.includes(engine.appType);
}
type ServiceIssue = { path?: string | (string | number)[]; message: string };

/** What is wrong with opening a database of the file to the internet, by its engine as `database` names it. */
function publicIssues(database: string | undefined, wanted: boolean | undefined): string[] {
    const engine = databaseEngines[database?.split("@")[0] as DatabaseEngine];
    if (!wanted || !engine || (PUBLIC_DATABASE_TYPES as readonly string[]).includes(engine.appType)) return [];
    return [`${database?.split("@")[0]} cannot be public. Services of its Environment reach it by its name.`];
}

/** A password protection whose secret the service does not list, so no value could ever reach it. */
function protectionIssues(wanted: FileProtection | undefined, secrets: string[] = []): string[] {
    if (typeof wanted !== "object" || secrets.includes(wanted.password.secret)) return [];
    return [`List ${wanted.password.secret} in secrets: the password is its value.`];
}

/** A database is reached only on its public port, so only allowed addresses apply to it. */
function trafficIssues(database: string | undefined, wanted: FileTraffic | undefined): string[] {
    if (database === undefined || wanted === undefined) return [];
    return (["rateLimit", "securityHeaders"] as const)
        .filter((key) => wanted[key] !== undefined)
        .map((key) => `Databases take only traffic.allow, not traffic.${key}.`);
}

/** A protocol as the service's `ports` and `expose` write it, tcp unless set. */
const protocolOf = (entry: number | { protocol?: "tcp" | "udp" }) =>
    typeof entry === "number" ? "tcp" : (entry.protocol ?? "tcp");

/** The ports a service listens on, as `port 8080/tcp`. */
function servicePorts(service: { port?: number; ports?: FastployService["ports"] }) {
    if (service.port !== undefined) return [`${service.port}/tcp`];
    return (service.ports ?? []).map(
        (entry) => `${typeof entry === "number" ? entry : entry.port}/${protocolOf(entry)}`,
    );
}

/**
 * What is wrong with a service's `expose`: a database, which public access covers, an exposure of a port the
 * service does not listen on, and a public port listed twice for one protocol.
 */
function exposeIssues(
    service: { database?: string; port?: number; ports?: FastployService["ports"] },
    wanted: FileExposure[] | undefined,
): ServiceIssue[] {
    if (wanted === undefined) return [];
    if (service.database !== undefined)
        return [{ message: "Databases do not take expose; public: true opens them to clients outside Fastploy." }];
    const listening = servicePorts(service);
    return wanted.flatMap((entry, index) => [
        ...(listening.includes(`${entry.port}/${protocolOf(entry)}`)
            ? []
            : [
                  {
                      path: [index, "port"],
                      message: `${entry.port}/${protocolOf(entry)} is not one of the service's ports. Add it to port or ports, or expose one of ${listening.join(", ") || "its ports"}.`,
                  },
              ]),
        ...samePublicPortIssues(wanted, entry, index),
    ]);
}

/** An exposure that an earlier one of the same public port and protocol repeats. */
function samePublicPortIssues(wanted: FileExposure[], entry: FileExposure, index: number): ServiceIssue[] {
    if (entry.public === undefined) return [];
    const earlier = wanted.slice(0, index).filter((other) => other.public === entry.public);
    if (earlier.some((other) => protocolOf(other) === protocolOf(entry)))
        return [
            { path: [index, "public"], message: `Public port ${entry.public}/${protocolOf(entry)} is listed twice.` },
        ];
    return [];
}

/** Autoscaling aims at a share of the CPU each replica reserves, so it needs that reservation. */
function autoscaleIssues(autoscale: unknown, resources: { cpu?: number } | undefined): string[] {
    return autoscale && !resources?.cpu
        ? ["autoscale needs resources.cpu, the CPU each replica reserves: autoscaling aims at a share of it."]
        : [];
}

/** Rules across keys, each returning its issues in the order the file reads. */
const serviceRules: ((service: z.output<typeof serviceObject>) => ServiceIssue[])[] = [
    (service) => {
        const sources = (["build", "image", "database"] as const).filter((key) => service[key] !== undefined);
        return sources.length > 1 ? [{ message: `Give only one of ${sources.join(", ")}.` }] : [];
    },
    (service) =>
        service.registry !== undefined && service.image === undefined
            ? [{ path: "registry", message: "Only services with an image take registry." }]
            : [],
    (service) =>
        service.port !== undefined && service.ports !== undefined
            ? [{ path: "ports", message: "Use port or ports, not both." }]
            : [],
    (service) =>
        service.replicas !== undefined && service.autoscale !== undefined
            ? [{ path: "autoscale", message: "Use replicas or autoscale, not both." }]
            : [],
    (service) =>
        autoscaleIssues(service.autoscale, service.resources).map((message) => ({ path: "autoscale", message })),
    (service) =>
        service.database === undefined
            ? []
            : appOnlyKeys
                  .filter((key) => service[key] !== undefined)
                  .map((key) => ({ path: key, message: "Databases do not take this key." })),
    (service) =>
        service.database === undefined && service.volume !== undefined
            ? [{ path: "volume", message: "Only databases take volume; use volumes for an App." }]
            : [],
    (service) =>
        service.database === undefined && service.volumeMax !== undefined
            ? [{ path: "volumeMax", message: "Only databases take volumeMax; use max in volumes for an App." }]
            : [],
    (service) =>
        service.volume && service.volumeMax && megabytes(service.volumeMax) < megabytes(service.volume)
            ? [{ path: "volumeMax", message: "volumeMax is the size of volume or more." }]
            : [],
    (service) =>
        (service.volumes ?? []).flatMap(({ size, max }, index) =>
            max && megabytes(max) < megabytes(size)
                ? [{ path: ["volumes", index, "max"], message: "max is the Volume's size or more." }]
                : [],
        ),
    (service) =>
        service.database === undefined && service.server !== undefined
            ? [{ path: "server", message: "Only databases take server; Fastploy places an App's Replicas." }]
            : [],
    (service) => backupIssues(service.database, service.backup).map((message) => ({ path: "backup", message })),
    (service) => publicIssues(service.database, service.public).map((message) => ({ path: "public", message })),
    (service) =>
        protectionIssues(service.protection, service.secrets).map((message) => ({ path: "protection", message })),
    (service) => trafficIssues(service.database, service.traffic).map((message) => ({ path: "traffic", message })),
    (service) =>
        exposeIssues(service, service.expose).map(({ path = [], message }) => ({
            path: ["expose", ...(Array.isArray(path) ? path : [path])],
            message,
        })),
    (service) =>
        service.database?.split("@")[0] === "postgres"
            ? []
            : (["pooler", "extensions"] as const)
                  .filter((key) => service[key] !== undefined)
                  .map((key) => ({ path: key, message: `Only PostgreSQL databases take ${key}.` })),
    (service) => {
        const minimum = minimumVolume(service.database);
        return minimum && service.volume && megabytes(service.volume) < minimum
            ? [{ path: "volume", message: `${service.database} needs a volume of at least ${sizeText(minimum)}.` }]
            : [];
    },
    (service) =>
        (service.secrets ?? [])
            .filter((name) => service.env && Object.hasOwn(service.env, name))
            .map((name) => ({
                path: "secrets",
                message: `${name} is in env too. A variable is either a literal in env or a secret.`,
            })),
];

const fastployServiceZodModel = serviceObject.superRefine((service, context) => {
    for (const rule of serviceRules)
        for (const { path, message } of rule(service))
            context.addIssue({ code: "custom", message, ...(path && { path: Array.isArray(path) ? path : [path] }) });
});

export type FastployService = z.infer<typeof fastployServiceZodModel>;

/**
 * What an Environment may change about a service: its addresses, including its public ports, which are per
 * Compute, who reaches it, scale, literal variables and backups.
 */
const serviceOverrideZodModel = z.strictObject({
    domains: serviceShape.domains,
    expose: serviceShape.expose,
    public: serviceShape.public,
    protection: serviceShape.protection,
    traffic: serviceShape.traffic,
    replicas: serviceShape.replicas,
    autoscale: serviceShape.autoscale,
    resources: serviceShape.resources,
    env: serviceShape.env,
    backup: serviceShape.backup,
});

export type FastployServiceOverride = z.infer<typeof serviceOverrideZodModel>;

export const fastployFileZodModel = z
    .strictObject({
        version: z.literal(FASTPLOY_FILE_VERSION).describe("The file format; always 1."),
        services: z
            .record(serviceName, fastployServiceZodModel)
            .refine((services) => Object.keys(services).length > 0, "Declare at least one service.")
            .refine((services) => Object.keys(services).length <= 50, "Declare at most 50 services.")
            .describe("Services by name. The name is the App's name and its private domain inside the Environment."),
        environments: z
            .record(
                z.string().regex(/^[a-z0-9_-]+$/, "Use the Environment's slug, like production or staging."),
                z.strictObject({ services: z.record(serviceName, serviceOverrideZodModel) }),
            )
            .optional()
            .describe(
                "Changes for one Environment, by its slug: a service's domains, expose, public, protection, traffic, replicas, autoscale, resources, env and backup. env merges with the service's; every other key replaces the service's as a whole.",
            ),
    })
    .superRefine((file, context) => {
        for (const issue of [...dependencyIssues(file.services), ...environmentIssues(file), ...publicPortIssues(file)])
            context.addIssue({ code: "custom", ...issue });
    });

type FileIssue = { path: (string | number)[]; message: string };

/** A `depends_on` that names no service of the file, or services that wait for each other. */
function dependencyIssues(services: Record<string, FastployService>): FileIssue[] {
    const cycle = dependencyCycle(
        new Map(Object.entries(services).map(([name, service]) => [name, service.depends_on ?? []])),
    );
    const circular = cycle
        ? [
              {
                  path: ["services", cycle[0], "depends_on"],
                  message: `${dependencyCycleText(cycle)} Remove one depends_on.`,
              },
          ]
        : [];
    const unknown = Object.entries(services).flatMap(([name, service]) =>
        (service.depends_on ?? [])
            .filter((dependency) => !Object.hasOwn(services, dependency))
            .map((dependency) => ({
                path: ["services", name, "depends_on"],
                message: `No service is named ${dependency}.`,
            })),
    );
    return [...unknown, ...circular];
}

export const dependencyCycleText = (cycle: string[]) => `These services wait for each other: ${cycle.join(" → ")}.`;

/**
 * An Environment's change to a service the file lacks, or one the service cannot take.
 */
function environmentIssues(file: {
    services: Record<string, FastployService>;
    environments?: Record<string, { services: Record<string, FastployServiceOverride> }>;
}): FileIssue[] {
    return Object.entries(file.environments ?? {}).flatMap(([slug, environment]) =>
        Object.entries(environment.services).flatMap(([name, override]) => {
            const path = ["environments", slug, "services", name];
            const service = file.services[name];
            if (!service) return [{ path, message: `No service is named ${name}.` }];
            return [
                ...overrideKeyIssues(service, override).map(({ key, message }) => ({ path: [...path, key], message })),
                ...backupIssues(service.database, override.backup).map((message) => ({
                    path: [...path, "backup"],
                    message,
                })),
                ...publicIssues(service.database, override.public).map((message) => ({
                    path: [...path, "public"],
                    message,
                })),
                ...overrideProtectionIssues(service, override.protection).map((message) => ({
                    path: [...path, "protection"],
                    message,
                })),
                ...trafficIssues(service.database, override.traffic).map((message) => ({
                    path: [...path, "traffic"],
                    message,
                })),
                ...overrideAutoscaleIssues(service, override).map((message) => ({
                    path: [...path, "autoscale"],
                    message,
                })),
                ...exposeIssues(service, override.expose).map(({ path: below = [], message }) => ({
                    path: [...path, "expose", ...(Array.isArray(below) ? below : [below])],
                    message,
                })),
            ];
        }),
    );
}

/**
 * A public port two services publish, in the file's services or as an Environment runs them: a Compute gives
 * each number to one service, whatever the protocol.
 */
function publicPortIssues(file: {
    services: Record<string, FastployService>;
    environments?: Record<string, { services: Record<string, FastployServiceOverride> }>;
}): FileIssue[] {
    type Scope = { name: string; expose?: FileExposure[]; path: (string | number)[] }[];
    const scopes: Scope[] = [
        Object.entries(file.services).map(([name, service]) => ({
            name,
            expose: service.expose,
            path: ["services", name],
        })),
        ...Object.entries(file.environments ?? {}).map(
            ([slug, environment]): Scope =>
                Object.entries(file.services).map(([name, service]) => {
                    const override = environment.services[name]?.expose;
                    return override
                        ? { name, expose: override, path: ["environments", slug, "services", name] }
                        : { name, expose: service.expose, path: ["services", name] };
                }),
        ),
    ];
    const issues = scopes.flatMap((scope) => {
        const owners = new Map<number, string>();
        return scope.flatMap(({ name, expose = [], path }) =>
            expose.flatMap((entry, index) => {
                if (entry.public === undefined) return [];
                const owner = owners.get(entry.public) ?? name;
                owners.set(entry.public, owner);
                if (owner === name) return [];
                return [
                    {
                        path: [...path, "expose", index, "public"],
                        message: `${owner} publishes ${entry.public} too. A public port belongs to one service, which may publish it over tcp and udp both.`,
                    },
                ];
            }),
        );
    });
    // An Environment that changes nothing about a port repeats the services' own issue.
    return issues.filter(
        (issue, index) => issues.findIndex((other) => other.path.join(".") === issue.path.join(".")) === index,
    );
}

/**
 * Autoscaling as an Environment runs the service, once its override changes the scale or the resources: the
 * override's resources replace the file's, and its replicas turn autoscaling off.
 */
function overrideAutoscaleIssues(service: FastployService, override: FastployServiceOverride): string[] {
    if (!override.autoscale && !override.resources) return [];
    const autoscale = override.replicas ? undefined : (override.autoscale ?? service.autoscale);
    return autoscaleIssues(autoscale, override.resources ?? service.resources);
}

/** The rules of the service's own keys that its Environment's keys could break. */
function overrideKeyIssues(service: FastployService, override: FastployServiceOverride) {
    const appOnly = overridableAppOnlyKeys.filter((key) => override[key] !== undefined);
    return [
        ...(service.database === undefined ? [] : appOnly).map((key) => ({
            key,
            message: "Databases do not take this key.",
        })),
        ...(override.replicas !== undefined && override.autoscale !== undefined
            ? [{ key: "autoscale", message: "Use replicas or autoscale, not both." }]
            : []),
        ...(service.secrets ?? [])
            .filter((name) => override.env && Object.hasOwn(override.env, name))
            .map((name) => ({
                key: "env",
                message: `${name} is in the service's secrets. A variable is either a literal in env or a secret.`,
            })),
    ];
}

/** An Environment's protection for a service: a password comes from the service's secrets. */
function overrideProtectionIssues(service: FastployService, wanted: FileProtection | undefined): string[] {
    return service.database === undefined ? protectionIssues(wanted, service.secrets) : [];
}

export type FastployFile = z.infer<typeof fastployFileZodModel>;
