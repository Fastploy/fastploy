import { posix } from "node:path";
import type { App } from "@prisma/client";
import {
    type DatabaseEngine,
    DEFAULT_POOL_SIZE,
    databaseEngines,
    dependencyCycleText,
    engineTemplate,
    type FastployService,
    megabytes,
    takesBackups,
} from "@/shared/model/fastploy-file.model";
import { findFileVersion } from "@/shared/templates/database-versions";
import { normalizeBuildVariableNames } from "@/shared/utils/build-variables.utils";
import { registryConnectionCovers } from "@/shared/utils/registry-host.utils";
import { dependencyCycle } from "@/shared/utils/stack-dependency.utils";
import { DEFAULT_DATABASE_BACKUP } from "../../backups/backup-policy.utils";
import { referenceVariables } from "../../deployments/deployment-variables.utils";
import { serviceCommands } from "../service-commands.utils";

/** Only those a service's keys mention are managed for it; the plan compares them all. */
export const MANAGED_COLUMNS = [
    "sourceType",
    "buildMethod",
    "containerImageSource",
    "containerRegistryConnectionId",
    "containerRegistryUsername",
    "gitUrl",
    "gitBranch",
    "githubAppInstallationId",
    "githubRepositoryId",
    "githubRepositoryOwner",
    "githubRepositoryName",
    "rootDirectory",
    "dockerfilePath",
    "dockerBuildContext",
    "dockerBuildTarget",
    "dockerBuildArgs",
    "buildVariableNames",
    "entrypoint",
    "startCommand",
    "replicas",
    "autoscalingEnabled",
    "autoscalingMinReplicas",
    "autoscalingMaxReplicas",
    "autoscalingCpuUtilization",
    "cpuReservation",
    "memoryReservation",
    "cpuLimit",
    "memoryLimit",
    "healthChechHttpGetPath",
    "healthCheckHttpPort",
    "healthCheckTcpPort",
    "healthCheckCommand",
    "healthCheckPeriodSeconds",
    "healthCheckTimeoutSeconds",
    "healthCheckFailureThreshold",
    "healthCheckStartPeriodSeconds",
    "preDeployCommand",
    "preDeployBackup",
    "vaultSelection",
    "vaultKeys",
    "connectionPooling",
    "connectionPoolSize",
    "protection",
    "rateLimit",
    "rateLimitAverage",
    "rateLimitPeriod",
    "rateLimitBurst",
    "rateLimitConcurrent",
    "allowedAddresses",
    "securityHeaders",
] as const;

export type ManagedSettings = Partial<Pick<App, (typeof MANAGED_COLUMNS)[number]>>;

export type PortSpec = { port: number; protocol: "TCP" | "UDP" };
export type DomainSpec = { hostname: string; pathPrefix: string; port: number };
/** Without `publicPort` the file leaves the number to Fastploy. */
export type ExposureSpec = { port: number; publicPort?: number; protocol: "TCP" | "UDP"; keepClientAddress: boolean };
/** In MB. Without `maxSize` the file leaves what it may grow to by itself alone. */
export type VolumeSpec = { containerMountPath: string; size: number; maxSize?: number; sharedAccess: boolean };
export type CronJobSpec = { name: string; schedule: string; command: string; timeoutMinutes: number; enabled: boolean };
export type BackupSpec = {
    schedule: string;
    retentionCount?: number;
    retentionDays?: number;
    storage?: string;
    continuous?: true;
};
/** `byDefault` only starts a schedule where none exists and never changes one set in the dashboard. */
export type DesiredBackup = BackupSpec & { defaultStorage?: string; byDefault?: true };

/** Undefined parts are not managed by the file. */
export type DesiredService = {
    name: string;
    appType: string;
    engine?: DatabaseEngine;
    /** The version `database` names, such as 8.4; undefined creates the recommended one and leaves one running alone. */
    version?: string;
    settings: ManagedSettings;
    /** `settings` holds the reference it deploys. */
    fileImage?: string;
    /** None means the best match pulls it. */
    registry?: string;
    ports?: PortSpec[];
    domains?: DomainSpec[];
    /** Undefined leaves them to the dashboard. */
    exposures?: ExposureSpec[];
    /** Undefined keeps them as they are. */
    generatedDomain?: "assign" | "remove";
    /** A Deployment reads its password from `secret`. */
    passwordProtection?: { username: string; secret: string };
    volumes?: VolumeSpec[];
    /** In MB. */
    dataVolumeSize?: number;
    /** In MB: what it may grow to by itself. */
    dataVolumeMax?: number;
    /** The Server a new database is made on, by name. */
    server?: string;
    cronJobs?: CronJobSpec[];
    /** Undefined leaves backups to the dashboard. */
    backup?: DesiredBackup | false;
    extensions?: string[];
    /** Unmanaged when the file does not say. */
    publicAccess?: boolean;
    env: Record<string, string>;
    secrets: string[];
    dependsOn: string[];
};

export type FileSourceContext = {
    github: {
        githubAppInstallationId: string;
        githubRepositoryId: string;
        githubRepositoryOwner: string;
        githubRepositoryName: string;
        gitBranch: string;
    } | null;
    vaultLinked: boolean;
    registries: { id: string; name: string; registryHost: string }[];
    backups?: { defaultStorage?: string; byDefault: boolean };
};

/** `services` already has its overrides applied. */
export function desiredServices(
    services: Record<string, FastployService>,
    context: FileSourceContext,
): DesiredService[] {
    const names = new Set(Object.keys(services));
    const desired = Object.entries(services).map(([name, service]) => desiredService(name, service, names, context));
    // The file's schema refuses a circle of `depends_on` alone; references order services too.
    const cycle = dependencyCycle(new Map(desired.map(({ name, dependsOn }) => [name, dependsOn])));
    if (cycle)
        throw new FileServiceError(
            cycle[0],
            `cannot deploy. ${dependencyCycleText(cycle)} Remove one reference or depends_on.`,
        );
    return desired;
}

/** The file's schema already refused one Fastploy does not run. */
function versionOf(database?: string): string | undefined {
    const written = database?.split("@")[1];
    const template = engineTemplate(database);
    return written && template ? findFileVersion(template, written)?.value : undefined;
}

function desiredService(
    name: string,
    service: FastployService,
    names: Set<string>,
    context: FileSourceContext,
): DesiredService {
    const engine = service.database?.split("@")[0] as DatabaseEngine | undefined;
    const ports = portsOf(service);
    const env = service.env ?? {};
    const referenced = referenceVariables(Object.values(env))
        .map(({ service: target }) => target)
        .filter((target) => target !== name && names.has(target));
    return {
        name,
        appType: engine ? databaseEngines[engine].appType : "APP",
        engine,
        version: versionOf(service.database),
        registry: service.registry,
        settings: {
            ...(engine ? {} : sourceSettings(name, service, context)),
            ...commandSettings(service),
            ...scaleSettings(service),
            ...resourceSettings(service),
            ...healthSettings(service, ports),
            ...poolerSettings(service),
            ...protectionSettings(service),
            ...trafficSettings(service, engine),
            ...preDeploySettings(service),
            ...(service.secrets && context.vaultLinked
                ? { vaultSelection: "SELECTED", vaultKeys: [...service.secrets].sort() }
                : {}),
        },
        fileImage: service.image,
        ports,
        domains: service.domains?.map((appDomain) => domainSpec(name, appDomain, ports)),
        // Databases take public access instead, which the model checks.
        exposures: service.expose?.map(exposureSpec),
        generatedDomain: engine ? undefined : generatedDomain(service, ports),
        passwordProtection: typeof service.protection === "object" ? service.protection.password : undefined,
        volumes: service.volumes?.map((volume) => ({
            containerMountPath: volume.path,
            size: megabytes(volume.size),
            ...(volume.max ? { maxSize: megabytes(volume.max) } : {}),
            sharedAccess: volume.shared ?? false,
        })),
        dataVolumeSize: service.volume ? megabytes(service.volume) : undefined,
        dataVolumeMax: service.volumeMax ? megabytes(service.volumeMax) : undefined,
        server: service.server,
        cronJobs: cronJobSpecs(service),
        backup: backupSpec(service, engine, context),
        extensions: service.extensions && [...new Set(service.extensions)].sort(),
        publicAccess: engine ? service.public : undefined,
        env,
        secrets: service.secrets ?? [],
        dependsOn: [...new Set([...(service.depends_on ?? []), ...referenced])],
    };
}

function registryConnectionId(name: string, image: string, wanted: string | undefined, context: FileSourceContext) {
    if (!wanted) return null;
    const connection = context.registries.find((registry) => registry.name === wanted);
    const names = context.registries.map((registry) => registry.name).join(", ") || "none yet";
    if (!connection)
        throw new FileServiceError(
            name,
            `names Registry connection ${wanted}, which does not exist. Choose one of: ${names}.`,
        );
    if (!registryConnectionCovers(connection.registryHost, image))
        throw new FileServiceError(
            name,
            `runs ${image}, but Registry connection ${wanted} is for ${connection.registryHost}.`,
        );
    return connection.id;
}

function sourceSettings(name: string, service: FastployService, context: FileSourceContext): ManagedSettings {
    // Their values may be secret.
    const cleared = {
        dockerBuildTarget: null,
        dockerBuildContext: null,
        rootDirectory: null,
        containerRegistryUsername: null,
    };
    if (service.image)
        return {
            ...cleared,
            sourceType: "CONTAINER",
            buildMethod: "AUTOMATIC",
            containerImageSource: service.image,
            containerRegistryConnectionId: registryConnectionId(name, service.image, service.registry, context),
            gitUrl: null,
            gitBranch: null,
            githubAppInstallationId: null,
            githubRepositoryId: null,
            githubRepositoryOwner: null,
            githubRepositoryName: null,
        };
    if (!context.github) throw new FileServiceError(name, "builds from source, but no GitHub repository is linked.");
    const build = service.build ?? {};
    const method = { auto: "AUTOMATIC", dockerfile: "DOCKERFILE", railpack: "RAILPACK" }[build.method ?? "auto"];
    // Dockerfile builds read only their paths, so the root becomes part of them.
    const inRoot = (path: string) => (method === "DOCKERFILE" && build.root ? posix.join(build.root, path) : path);
    return {
        ...cleared,
        ...context.github,
        sourceType: "GITHUB",
        gitUrl: `https://github.com/${context.github.githubRepositoryOwner}/${context.github.githubRepositoryName}.git`,
        containerImageSource: null,
        containerRegistryConnectionId: null,
        buildMethod: method,
        rootDirectory: method === "DOCKERFILE" ? null : (build.root ?? null),
        dockerfilePath: inRoot(build.dockerfile ?? "./Dockerfile"),
        dockerBuildContext: build.context ? inRoot(build.context) : null,
        dockerBuildTarget: build.target ?? null,
        ...(build.args && { dockerBuildArgs: JSON.stringify(build.args) }),
        ...(build.env && { buildVariableNames: normalizeBuildVariableNames(build.env) }),
    };
}

/**
 * `command` runs in place of the image's entrypoint and command, `args` after it, or through the image's entrypoint
 * without one. They are read as the columns they once filled, so a file applied again runs what it ran before.
 */
function commandSettings(service: FastployService): ManagedSettings {
    if (service.command === undefined && service.args === undefined) return {};
    return serviceCommands({
        containerCommand: typeof service.command === "string" ? service.command : null,
        containerEntrypointJson: Array.isArray(service.command) ? JSON.stringify(service.command) : null,
        containerArgs: service.args ? JSON.stringify(service.args) : null,
    });
}

function scaleSettings(service: FastployService): ManagedSettings {
    if (service.autoscale)
        return {
            replicas: service.autoscale.min,
            autoscalingEnabled: true,
            autoscalingMinReplicas: service.autoscale.min,
            autoscalingMaxReplicas: service.autoscale.max,
            autoscalingCpuUtilization: service.autoscale.cpu ?? 70,
        };
    if (service.replicas !== undefined) return { replicas: service.replicas, autoscalingEnabled: false };
    return {};
}

function resourceSettings({ resources }: FastployService): ManagedSettings {
    if (!resources) return {};
    const millicores = (cores?: number) => (cores === undefined ? null : Math.round(cores * 1_000));
    const memory = (size?: string) => (size === undefined ? null : megabytes(size));
    return {
        cpuReservation: millicores(resources.cpu),
        memoryReservation: memory(resources.memory),
        cpuLimit: millicores(resources.cpuLimit),
        memoryLimit: memory(resources.memoryLimit),
    };
}

function preDeploySettings({ predeploy }: FastployService): ManagedSettings {
    if (predeploy === undefined) return {};
    if (typeof predeploy === "string") return { preDeployCommand: predeploy, preDeployBackup: false };
    return { preDeployCommand: predeploy.command, preDeployBackup: predeploy.backup ?? false };
}

function poolerSettings({ pooler }: FastployService): ManagedSettings {
    if (pooler === undefined) return {};
    if (pooler === false) return { connectionPooling: false };
    return { connectionPooling: true, connectionPoolSize: pooler === true ? DEFAULT_POOL_SIZE : pooler.size };
}

function protectionSettings({ protection }: FastployService): ManagedSettings {
    if (protection === undefined) return {};
    if (typeof protection === "object") return { protection: "PASSWORD" };
    return { protection: protection === "team" ? "TEAM" : "NONE" };
}

/** A key `traffic` leaves out is off. */
function trafficSettings({ traffic }: FastployService, engine?: DatabaseEngine): ManagedSettings {
    if (traffic === undefined) return {};
    const allowedAddresses = traffic.allow ?? [];
    if (engine) return { allowedAddresses };
    return {
        ...rateLimitSettings(traffic.rateLimit),
        allowedAddresses,
        securityHeaders: traffic.securityHeaders ?? false,
    };
}

const RATE_LIMIT_MODES: Record<string, string> = { normal: "NORMAL", strict: "STRICT" };
const NO_CUSTOM_RATE = {
    rateLimitAverage: null,
    rateLimitPeriod: "SECOND",
    rateLimitBurst: null,
    rateLimitConcurrent: null,
};

function rateLimitSettings(limit: NonNullable<FastployService["traffic"]>["rateLimit"]): ManagedSettings {
    if (typeof limit !== "object") return { ...NO_CUSTOM_RATE, rateLimit: RATE_LIMIT_MODES[String(limit)] ?? "OFF" };
    return {
        rateLimit: "CUSTOM",
        rateLimitAverage: limit.average,
        rateLimitPeriod: limit.per === "minute" ? "MINUTE" : "SECOND",
        rateLimitBurst: limit.burst ?? null,
        rateLimitConcurrent: limit.concurrent ?? null,
    };
}

function healthSettings({ healthcheck }: FastployService, ports?: PortSpec[]): ManagedSettings {
    if (!healthcheck) return {};
    return {
        healthChechHttpGetPath: healthcheck.path ?? null,
        healthCheckHttpPort: healthcheck.path ? (healthcheck.port ?? ports?.[0]?.port ?? 80) : null,
        healthCheckTcpPort: healthcheck.tcp ?? null,
        healthCheckCommand: healthcheck.command ? JSON.stringify(healthcheck.command) : null,
        healthCheckPeriodSeconds: healthcheck.interval ?? 15,
        healthCheckTimeoutSeconds: healthcheck.timeout ?? 5,
        healthCheckFailureThreshold: healthcheck.retries ?? 3,
        healthCheckStartPeriodSeconds: healthcheck.startPeriod ?? 0,
    };
}

function portsOf(service: FastployService): PortSpec[] | undefined {
    if (service.port !== undefined) return [{ port: service.port, protocol: "TCP" }];
    return service.ports?.map((entry) =>
        typeof entry === "number"
            ? { port: entry, protocol: "TCP" }
            : { port: entry.port, protocol: entry.protocol === "udp" ? "UDP" : "TCP" },
    );
}

function cronJobSpecs({ cronJobs }: FastployService): CronJobSpec[] | undefined {
    return (
        cronJobs &&
        Object.entries(cronJobs).map(([name, job]) => ({
            name,
            schedule: job.schedule,
            command: job.command,
            timeoutMinutes: job.timeout ?? 60,
            enabled: job.enabled ?? true,
        }))
    );
}

function exposureSpec(entry: NonNullable<FastployService["expose"]>[number]): ExposureSpec {
    return {
        port: entry.port,
        publicPort: entry.public,
        protocol: entry.protocol === "udp" ? "UDP" : "TCP",
        keepClientAddress: entry.keepClientAddress ?? false,
    };
}

/** HTTP needs TCP, so a service with only UDP ports gets no generated domain. */
function generatedDomain(service: FastployService, ports?: PortSpec[]): DesiredService["generatedDomain"] {
    if (service.public === false) return "remove";
    if (service.domains?.length || !ports?.some(({ protocol }) => protocol === "TCP")) return undefined;
    return "assign";
}

function domainSpec(name: string, appDomain: string, ports?: PortSpec[]): DomainSpec {
    const port = ports?.find(({ protocol }) => protocol === "TCP")?.port;
    if (port === undefined) throw new FileServiceError(name, "has domains but no TCP port to send them to.");
    const slash = appDomain.indexOf("/");
    const path = slash < 0 ? "/" : `/${appDomain.slice(slash + 1).replace(/\/+$/, "")}`;
    return { hostname: (slash < 0 ? appDomain : appDomain.slice(0, slash)).toLowerCase(), pathPrefix: path, port };
}

export class FileServiceError extends Error {
    constructor(
        readonly service: string,
        problem: string,
    ) {
        super(`${service} ${problem}`);
        this.name = FileServiceError.name;
    }
}

function backupSpec(
    service: FastployService,
    engine: DatabaseEngine | undefined,
    { backups }: FileSourceContext,
): DesiredBackup | false | undefined {
    if (service.backup === false) return false;
    const defaultStorage = backups?.defaultStorage && { defaultStorage: backups.defaultStorage };
    if (!service.backup)
        return engine && takesBackups(engine) && backups?.byDefault
            ? { ...DEFAULT_DATABASE_BACKUP, ...defaultStorage, byDefault: true }
            : undefined;
    return {
        schedule: service.backup.schedule,
        ...(typeof service.backup.keep === "number"
            ? { retentionCount: service.backup.keep }
            : { retentionDays: service.backup.keep.days }),
        ...(service.backup.storage ? { storage: service.backup.storage } : defaultStorage),
        ...(service.backup.continuous ? { continuous: true as const } : {}),
    };
}
