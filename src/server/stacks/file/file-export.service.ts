import { stringify } from "yaml";
import {
    type DatabaseEngine,
    DEFAULT_POOL_SIZE,
    databaseEngines,
    engineTemplate,
    type FastployService,
    serviceNamePattern,
    sizeText,
} from "@/shared/model/fastploy-file.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { DEFAULT_LARGEST_VOLUME_MB } from "@/shared/model/volume-edit.model";
import { fileVersionText } from "@/shared/templates/database-versions";
import { commandWords } from "@/shared/utils/command-words.utils";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import { isCredentialLiteral } from "@/shared/utils/fastploy-file.utils";
import dataAccess from "../../adapters/db.client";
import postgresExtensionService from "../../apps/postgres-extension.service";
import type { ManagedSettings } from "./file-desired-state.utils";
import type { CurrentService } from "./file-plan.utils";
import fileStateService from "./file-state.service";

type ExportGap = { app: string; reason: string };

const engines = Object.entries(databaseEngines) as [DatabaseEngine, (typeof databaseEngines)[DatabaseEngine]][];
const references = /\$\{\{/;

/**
 * Credentials never leave: references and plain settings stay literals in env, and a credential becomes a secret name.
 */
class FileExportService {
    async export(organizationId: string, environmentId: string): Promise<{ yaml: string; gaps: ExportGap[] }> {
        const environment = await dataAccess.client.environment.findFirst({
            where: { id: environmentId, organizationId },
            select: {
                id: true,
                apps: { where: { previewSourceAppId: null, deletionStatus: null }, select: { name: true } },
            },
        });
        if (!environment) throw new ServiceException("Environment not found.");
        const current = await fileStateService.current(
            environment.id,
            "",
            environment.apps.map(({ name }) => name),
        );
        const services: Record<string, FastployService> = {};
        const gaps: ExportGap[] = [];
        const notes = [...current.values()].flatMap(dashboardNotes);
        const postgres: { app: CurrentService; service: FastployService }[] = [];
        for (const app of [...current.values()].sort((a, b) => a.name.localeCompare(b.name))) {
            const service = exportService(app);
            if ("reason" in service) gaps.push({ app: app.name, reason: service.reason });
            else services[app.name] = service.service;
            if (app.appType === "POSTGRES" && !("reason" in service)) postgres.push({ app, service: service.service });
        }
        const installed = await mapConcurrent(postgres, 4, async (entry) => ({
            ...entry,
            extensions: await installedExtensions(entry.app.appId),
        }));
        for (const { app, service, extensions } of installed) {
            if (!extensions) notes.push(`# ${app.name} is not running, so its extensions may be missing below.`);
            const listed = extensions ?? app.extensions;
            if (listed.length) service.extensions = listed;
        }
        const header = [
            "# yaml-language-server: $schema=https://app.fastploy.com/schema/v1.json",
            "# Exported from Fastploy. Secret values stay in Fastploy; set them with fastploy env request.",
            ...gaps.map(({ app, reason }) => `# Left out ${app}: ${reason}`),
            ...notes,
        ].join("\n");
        return { yaml: `${header}\n${stringify({ version: 1, services })}`, gaps };
    }
}

export function exportService(app: CurrentService): { service: FastployService } | { reason: string } {
    if (!serviceNamePattern.test(app.name) || app.name === "environment")
        return { reason: "rename it to lowercase letters, digits and hyphens first." };
    const engine = engines.find(([, known]) => known.appType === app.appType)?.[0];
    if (app.appType !== "APP" && !engine) return { reason: "its database engine has no fastploy.yaml name." };
    if (engine) return { service: databaseService(app, engine) };
    const source = sourceOf(app.settings, app.fileImage);
    if (!source) return { reason: "it builds from a Git URL; fastploy.yaml builds from the linked GitHub repository." };
    const protection = protectionOf(app);
    const { env, secrets } = variablesOf(app, typeof protection === "object" ? [protection.password.secret] : []);
    const service: FastployService = {
        ...source,
        ...(source.image && app.registry ? { registry: app.registry } : {}),
        ...commandOf(app.settings),
        ...portsOf(app),
        ...exposeOf(app),
        ...hostnamesOf(app),
        ...(protection ? { protection } : {}),
        ...trafficOf(app.settings),
        ...scaleOf(app.settings),
        ...resourcesOf(app.settings),
        ...healthOf(app.settings),
        ...preDeployOf(app.settings),
        ...(Object.keys(env).length ? { env } : {}),
        ...(secrets.length ? { secrets } : {}),
        ...volumesOf(app),
        ...(app.cronJobs.length
            ? {
                  cronJobs: Object.fromEntries(
                      app.cronJobs.map((job) => [
                          job.name,
                          {
                              schedule: job.schedule,
                              command: job.command,
                              timeout: job.timeoutMinutes,
                              enabled: job.enabled,
                          },
                      ]),
                  ),
              }
            : {}),
    };
    return { service };
}

async function installedExtensions(appId: string) {
    try {
        const extensions = await postgresExtensionService.list(appId);
        return extensions
            .filter(({ installedVersion, planned, waiting }) => installedVersion || planned || waiting)
            .map(({ name }) => name);
    } catch {
        return undefined;
    }
}

/** Its template generates its credentials. */
function databaseService(app: CurrentService, engine: DatabaseEngine): FastployService {
    const { connectionPooling, connectionPoolSize } = app.settings;
    return {
        database: databaseKey(app, engine),
        ...(app.volumes[0] ? { volume: sizeText(app.volumes[0].size), ...largestOf(app.volumes[0], "volumeMax") } : {}),
        ...(connectionPooling
            ? { pooler: connectionPoolSize === DEFAULT_POOL_SIZE ? true : { size: connectionPoolSize } }
            : {}),
        ...(app.publicAccess ? { public: true } : {}),
        ...trafficOf(app.settings, true),
        ...resourcesOf(app.settings),
        ...backupOf(app.backup),
    };
}

/**
 * With the version it runs, by its major where that names one series, so applying the file elsewhere creates that
 * version and the file stays valid once the template moves to the major's next series.
 */
function databaseKey(app: CurrentService, engine: DatabaseEngine) {
    const template = engineTemplate(engine);
    return app.version && template ? `${engine}@${fileVersionText(template, app.version)}` : engine;
}

function backupOf(backup: CurrentService["backup"]): Partial<FastployService> {
    if (!backup) return {};
    if (!backup.enabled) return { backup: false };
    return {
        backup: {
            schedule: backup.schedule,
            keep: backup.retentionDays ? { days: backup.retentionDays } : (backup.retentionCount ?? 7),
            ...(backup.storage ? { storage: backup.storage } : {}),
            ...(backup.continuous ? { continuous: true } : {}),
        },
    };
}

/** Not the tag CI deployed since. */
function sourceOf(settings: Required<ManagedSettings>, fileImage: string | null): Partial<FastployService> | undefined {
    if (settings.sourceType === "CONTAINER" && settings.containerImageSource)
        return { image: fileImage ?? settings.containerImageSource };
    if (settings.sourceType !== "GITHUB") return undefined;
    const method = { AUTOMATIC: "auto", DOCKERFILE: "dockerfile", RAILPACK: "railpack" }[settings.buildMethod] as
        | "auto"
        | "dockerfile"
        | "railpack"
        | undefined;
    const build = {
        ...(method && method !== "auto" ? { method } : {}),
        // Dockerfile builds ignore the root directory; their paths are complete.
        ...(settings.rootDirectory && method !== "dockerfile" ? { root: settings.rootDirectory } : {}),
        ...(method === "dockerfile" && settings.dockerfilePath && settings.dockerfilePath !== "./Dockerfile"
            ? { dockerfile: settings.dockerfilePath }
            : {}),
        ...(settings.dockerBuildContext ? { context: settings.dockerBuildContext } : {}),
        ...(settings.dockerBuildTarget ? { target: settings.dockerBuildTarget } : {}),
        // The automatic rule picks names like NEXT_PUBLIC_* by itself, so only marked ones are written.
        ...(settings.buildVariableNames.length ? { env: settings.buildVariableNames } : {}),
    };
    return Object.keys(build).length ? { build } : {};
}

/** The file's `command` is the entrypoint and its `args` the start command's words, as `commandSettings` reads them. */
function commandOf(settings: Required<ManagedSettings>): Partial<FastployService> {
    return {
        ...(settings.entrypoint ? { command: settings.entrypoint } : {}),
        // An empty start command still runs none of the image's command.
        ...(settings.startCommand == null ? {} : { args: commandWords(settings.startCommand) }),
    };
}

/** The dashboard lets an exposure publish a port the App does not list; the file must list it. */
function portsOf(app: CurrentService): Partial<FastployService> {
    const key = ({ port, protocol }: { port: number; protocol: string }) => `${port}/${protocol}`;
    const listed = new Set(app.ports.map(key));
    const ports = [
        ...app.ports,
        ...app.exposures.filter((exposure, index, all) => {
            const first = all.findIndex((other) => key(other) === key(exposure)) === index;
            return first && !listed.has(key(exposure));
        }),
    ];
    if (ports.length === 0) return {};
    if (ports.length === 1 && ports[0].protocol === "TCP") return { port: ports[0].port };
    return {
        ports: ports.map(({ port, protocol }) => (protocol === "TCP" ? port : { port, protocol: "udp" as const })),
    };
}

function exposeOf(app: CurrentService): Partial<FastployService> {
    if (!app.exposures.length) return {};
    return {
        expose: app.exposures.map(({ port, publicPort, protocol, keepClientAddress }) => ({
            port,
            public: publicPort,
            ...(protocol === "UDP" ? { protocol: "udp" as const } : {}),
            ...(keepClientAddress ? { keepClientAddress: true } : {}),
        })),
    };
}

/** A web App without any hostname exports `public: false`, else applying would give it a generated domain. */
function hostnamesOf(app: CurrentService): Partial<FastployService> {
    if (app.domains.length)
        return {
            domains: app.domains.map(
                ({ hostname, pathPrefix }) => `${hostname}${pathPrefix === "/" ? "" : pathPrefix}`,
            ),
        };
    const web = app.ports.some(({ protocol }) => protocol === "TCP");
    return web && !app.generatedDomains.length ? { public: false } : {};
}

/** Writing these would put a secret in the file. */
function dashboardNotes(app: CurrentService) {
    const notes: string[] = [];
    if (app.settings.protection === "PASSWORD" && !fileCredential(app))
        notes.push(
            `# ${app.name} keeps the password protection set in the dashboard. To declare it here, name its password with a secret under protection.password.`,
        );
    // The dashboard never shows build args again once saved, as they may hold credentials.
    if (app.settings.sourceType === "GITHUB" && Object.keys(JSON.parse(app.settings.dockerBuildArgs || "{}")).length)
        notes.push(
            `# ${app.name} keeps the Docker build args set in the dashboard, whose values may be secret. To declare them here, write them under build.args.`,
        );
    if (app.appType !== "APP" && !app.version)
        notes.push(
            `# ${app.name} runs a version fastploy.yaml does not offer. Applying the file elsewhere creates the recommended version.`,
        );
    const unmanaged = unmanagedSettings(app);
    if (unmanaged.length)
        notes.push(
            `# ${app.name} keeps ${settingList.format(unmanaged)}, which fastploy.yaml can't declare yet. Applying the file leaves them as they are.`,
        );
    return notes;
}

const settingList = new Intl.ListFormat("en", { type: "conjunction" });

function unmanagedSettings({ unmanaged }: CurrentService) {
    if (!unmanaged) return [];
    return [
        unmanaged.stopSignal && `the stop signal ${unmanaged.stopSignal}`,
        unmanaged.stopGracePeriodSeconds != null && `${unmanaged.stopGracePeriodSeconds} seconds to stop`,
        unmanaged.healthCheckStartIntervalSeconds !== 5 &&
            `health checks every ${unmanaged.healthCheckStartIntervalSeconds} seconds while it starts`,
    ].filter((setting): setting is string => typeof setting === "string");
}

function scaleOf(settings: Required<ManagedSettings>): Partial<FastployService> {
    if (settings.autoscalingEnabled)
        return {
            autoscale: {
                min: settings.autoscalingMinReplicas,
                max: settings.autoscalingMaxReplicas,
                cpu: settings.autoscalingCpuUtilization,
            },
        };
    return settings.replicas > 1 ? { replicas: settings.replicas } : {};
}

function resourcesOf(settings: Required<ManagedSettings>): Partial<FastployService> {
    const cores = (millicores: number | null) => (millicores ? millicores / 1_000 : undefined);
    const size = (megabytes: number | null) => (megabytes ? sizeText(megabytes) : undefined);
    const resources = Object.fromEntries(
        Object.entries({
            cpu: cores(settings.cpuReservation),
            memory: size(settings.memoryReservation),
            cpuLimit: cores(settings.cpuLimit),
            memoryLimit: size(settings.memoryLimit),
        }).filter(([, value]) => value !== undefined),
    );
    return Object.keys(resources).length ? { resources } : {};
}

function preDeployOf({ preDeployCommand: command, preDeployBackup }: ManagedSettings): Partial<FastployService> {
    if (!command) return {};
    return { predeploy: preDeployBackup ? { command, backup: true } : command };
}

function healthOf(settings: Required<ManagedSettings>): Partial<FastployService> {
    const kind = settings.healthChechHttpGetPath
        ? {
              path: settings.healthChechHttpGetPath,
              ...(settings.healthCheckHttpPort ? { port: settings.healthCheckHttpPort } : {}),
          }
        : settings.healthCheckTcpPort
          ? { tcp: settings.healthCheckTcpPort }
          : settings.healthCheckCommand
            ? { command: JSON.parse(settings.healthCheckCommand) as string[] }
            : undefined;
    if (!kind) return {};
    return {
        healthcheck: {
            ...kind,
            interval: settings.healthCheckPeriodSeconds,
            timeout: settings.healthCheckTimeoutSeconds,
            retries: settings.healthCheckFailureThreshold,
            ...(settings.healthCheckStartPeriodSeconds ? { startPeriod: settings.healthCheckStartPeriodSeconds } : {}),
        },
    };
}

function fileCredential({ basicAuths: [only, ...others] }: CurrentService) {
    return !others.length && only?.passwordVariable
        ? { username: only.username, secret: only.passwordVariable }
        : undefined;
}

function trafficOf(settings: Required<ManagedSettings>, database = false): Partial<FastployService> {
    const traffic: NonNullable<FastployService["traffic"]> = {
        ...(!database && rateLimitOf(settings) ? { rateLimit: rateLimitOf(settings) } : {}),
        ...(settings.allowedAddresses.length ? { allow: settings.allowedAddresses } : {}),
        ...(!database && settings.securityHeaders ? { securityHeaders: true } : {}),
    };
    return Object.keys(traffic).length ? { traffic } : {};
}

function rateLimitOf(settings: Required<ManagedSettings>): NonNullable<FastployService["traffic"]>["rateLimit"] {
    if (settings.rateLimit === "NORMAL" || settings.rateLimit === "STRICT")
        return settings.rateLimit === "NORMAL" ? "normal" : "strict";
    if (settings.rateLimit !== "CUSTOM" || !settings.rateLimitAverage) return undefined;
    return {
        average: settings.rateLimitAverage,
        ...(settings.rateLimitPeriod === "MINUTE" ? { per: "minute" as const } : {}),
        ...(settings.rateLimitBurst ? { burst: settings.rateLimitBurst } : {}),
        ...(settings.rateLimitConcurrent ? { concurrent: settings.rateLimitConcurrent } : {}),
    };
}

/** A password set in the dashboard has no secret to name. */
function protectionOf(app: CurrentService): FastployService["protection"] {
    if (app.settings.protection === "TEAM") return "team";
    const password = app.settings.protection === "PASSWORD" ? fileCredential(app) : undefined;
    return password && { password };
}

/** A credential, a Zeeli Vault key and each name in `named` become secret names. */
function variablesOf(app: CurrentService, named: string[]) {
    const vault = app.settings.vaultSelection === "SELECTED" ? app.settings.vaultKeys : [];
    const secretNames = new Set([...vault, ...named]);
    const literal = ([name, value]: [string, string]) =>
        references.test(value) || (!secretNames.has(name) && !isCredentialLiteral(name, value));
    const entries = Object.entries(app.variables);
    const env = Object.fromEntries(entries.filter(literal));
    const secrets = new Set([...entries.filter((entry) => !literal(entry)).map(([name]) => name), ...secretNames]);
    return { env, secrets: [...secrets].sort() };
}

/** Only one someone changed: a file without it gets the default. */
const largestOf = <Key extends string>({ maxSize }: { maxSize: number }, key: Key): { [K in Key]?: string } =>
    maxSize === DEFAULT_LARGEST_VOLUME_MB ? {} : ({ [key]: sizeText(maxSize) } as { [K in Key]?: string });

function volumesOf(app: CurrentService): Partial<FastployService> {
    if (!app.volumes.length) return {};
    return {
        volumes: app.volumes.map((volume) => ({
            path: volume.containerMountPath,
            size: sizeText(volume.size),
            ...largestOf(volume, "max"),
            ...(volume.sharedAccess ? { shared: true } : {}),
        })),
    };
}

const fileExportService = new FileExportService();
export default fileExportService;
