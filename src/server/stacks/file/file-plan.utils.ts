import type { App } from "@prisma/client";
import { formatMegabytes } from "@/shared/format/number";
import { engineTemplate } from "@/shared/model/fastploy-file.model";
import type { ServicePlan } from "@/shared/model/fastploy-plan.model";
import { publicPortConflict } from "@/shared/model/public-port-edit.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { fileVersionText, findDatabaseVersion } from "@/shared/templates/database-versions";
import { commandWords } from "@/shared/utils/command-words.utils";
import { sameImageRepository, shortDigest, withImageOverride } from "@/shared/utils/image-reference.utils";
import { listChangeText } from "@/shared/utils/list-change.utils";
import type { ImageCheck } from "../../deployments/image-pull.service";
import type {
    BackupSpec,
    CronJobSpec,
    DesiredBackup,
    DesiredService,
    DomainSpec,
    ExposureSpec,
    ManagedSettings,
    PortSpec,
    VolumeSpec,
} from "./file-desired-state.utils";

export type CurrentService = {
    appId: string;
    name: string;
    appType: string;
    settings: Required<ManagedSettings>;
    ports: PortSpec[];
    exposures: (ExposureSpec & { publicPort: number })[];
    domains: DomainSpec[];
    generatedDomains: string[];
    /** `passwordVariable` names the variable a credential from the file reads. */
    basicAuths: { username: string; passwordVariable: string | null }[];
    volumes: (Required<VolumeSpec> & { id: string })[];
    cronJobs: CronJobSpec[];
    /** Its continuous one when it has no daily one. */
    backup?: BackupSpec & { enabled: boolean };
    continuousBackup?: BackupSpec & { enabled: boolean };
    extensions: string[];
    /** The offered version a database runs, such as 8.4; undefined for an App or a series Fastploy does not offer. */
    version?: string;
    publicAccess: boolean;
    variables: Record<string, string>;
    fileImage: string | null;
    /** Applying leaves them as they are. */
    unmanaged?: Pick<App, "stopSignal" | "stopGracePeriodSeconds" | "healthCheckStartIntervalSeconds">;
    stack?: { id: string; name: string };
    /** Null leaves it to the best match. */
    registry: string | null;
    imageDigest: string | null;
};

/** The file's words, not column names. */
const settingLabels: [keyof ManagedSettings, string][] = [
    ["containerImageSource", "image"],
    ["containerRegistryUsername", "registry credentials"],
    ["sourceType", "source"],
    ["gitBranch", "branch"],
    ["buildMethod", "build method"],
    ["rootDirectory", "build root"],
    ["dockerfilePath", "Dockerfile"],
    ["dockerBuildContext", "build context"],
    ["dockerBuildTarget", "build target"],
    ["dockerBuildArgs", "build args"],
    ["buildVariableNames", "build env"],
    ["entrypoint", "command"],
    ["startCommand", "args"],
    ["replicas", "replicas"],
    ["autoscalingEnabled", "autoscale"],
    ["autoscalingMinReplicas", "autoscale min"],
    ["autoscalingMaxReplicas", "autoscale max"],
    ["autoscalingCpuUtilization", "autoscale cpu"],
    ["cpuReservation", "cpu"],
    ["memoryReservation", "memory"],
    ["cpuLimit", "cpu limit"],
    ["memoryLimit", "memory limit"],
    ["healthChechHttpGetPath", "healthcheck path"],
    ["healthCheckHttpPort", "healthcheck port"],
    ["healthCheckTcpPort", "healthcheck tcp"],
    ["healthCheckCommand", "healthcheck command"],
    ["healthCheckPeriodSeconds", "healthcheck interval"],
    ["healthCheckTimeoutSeconds", "healthcheck timeout"],
    ["healthCheckFailureThreshold", "healthcheck retries"],
    ["healthCheckStartPeriodSeconds", "healthcheck start period"],
    ["preDeployCommand", "predeploy"],
    ["preDeployBackup", "predeploy backup"],
    ["vaultKeys", "secrets from Zeeli Vault"],
];

/** The file's password credential is not live: a Deployment reads its password from the secret. */
const liveLabels: [keyof ManagedSettings, string][] = [
    ["protection", "protection"],
    ["rateLimit", "rate limit"],
    ["rateLimitAverage", "rate limit average"],
    ["rateLimitPeriod", "rate limit per"],
    ["rateLimitBurst", "rate limit burst"],
    ["rateLimitConcurrent", "rate limit concurrent"],
    ["allowedAddresses", "allowed addresses"],
    ["securityHeaders", "security headers"],
    ["connectionPooling", "pooler"],
    ["connectionPoolSize", "pooler size"],
];

/** CPU in millicores, memory in MB. */
const cores = (millicores: unknown) => `${Number(millicores) / 1_000} CPU`;
const megabytes = (size: unknown) => `${Number(size)}MB`;
const units: Partial<Record<keyof ManagedSettings, (value: unknown) => string>> = {
    cpuReservation: cores,
    cpuLimit: cores,
    memoryReservation: megabytes,
    memoryLimit: megabytes,
    protection: (mode) => String(mode).toLowerCase(),
    rateLimit: (mode) => String(mode).toLowerCase(),
    rateLimitPeriod: (period) => String(period).toLowerCase(),
};

/** Credentials and ids are named, never shown. */
const quiet = new Set<keyof ManagedSettings>([
    "dockerBuildArgs",
    "githubAppInstallationId",
    "githubRepositoryId",
    "containerRegistryUsername",
]);

/** As the dashboard stores them. */
const nothing = (value: unknown) => (value === undefined || value === "" ? null : value);
const same = (a: unknown, b: unknown) => JSON.stringify(nothing(a)) === JSON.stringify(nothing(b));
/**
 * What a command runs, so lines quoted differently that split into the same words are the same. An empty start
 * command (`args: []`) still runs none of the image's command, where none runs the image's; an empty entrypoint is none.
 */
function commandRun(key: "entrypoint" | "startCommand", value: unknown) {
    if (typeof value !== "string") return key === "entrypoint" ? [] : null;
    try {
        return commandWords(value);
    } catch {
        return value;
    }
}

const sameSetting = (key: keyof ManagedSettings, a: unknown, b: unknown) =>
    key === "entrypoint" || key === "startCommand"
        ? JSON.stringify(commandRun(key, a)) === JSON.stringify(commandRun(key, b))
        : same(a, b);
const show = (value: unknown, unit: (value: unknown) => string = String) =>
    value === null || value === undefined || value === "" ? "none" : unit(value);
const domainKey = ({ hostname, pathPrefix }: Pick<DomainSpec, "hostname" | "pathPrefix">) =>
    `${hostname}${pathPrefix === "/" ? "" : pathPrefix}`;

export type ImageChoice = { images?: Record<string, string>; tag?: string; release?: Record<string, string> };

/** Each overriding the one before. */
export function chosenImages(desired: DesiredService[], { images = {}, tag, release = {} }: ImageChoice) {
    const imageServices = desired.filter(({ fileImage }) => fileImage);
    const released = imageServices.flatMap(({ name, fileImage }) => {
        const image = release[name];
        return image && fileImage && sameImageRepository(image, fileImage) ? [[name, image]] : [];
    });
    const tagged = tag ? imageServices.map(({ name }) => [name, tag]) : [];
    return { ...Object.fromEntries(released), ...Object.fromEntries(tagged), ...images };
}

/**
 * A tag or digest from CI goes onto the file's repository; without one, a service keeps the image it runs while its
 * `image:` is unchanged.
 */
export function withDeployedImages(
    desired: DesiredService[],
    current: Map<string, CurrentService>,
    wanted: Record<string, string> = {},
): DesiredService[] {
    const byName = new Map(desired.map((service) => [service.name, service]));
    for (const name of Object.keys(wanted)) {
        const service = byName.get(name);
        if (!service) throw new ServiceException(`fastploy.yaml has no service named ${name}.`);
        if (!service.fileImage)
            throw new ServiceException(
                `${name} has no image in fastploy.yaml. Only services that run an image take one.`,
            );
    }
    return desired.map((service) => {
        if (!service.fileImage) return service;
        const deploys =
            wanted[service.name] === undefined
                ? runningImage(service.fileImage, current.get(service.name))
                : withImageOverride(service.fileImage, wanted[service.name]);
        return { ...service, settings: { ...service.settings, containerImageSource: deploys } };
    });
}

function runningImage(fileImage: string, running?: CurrentService) {
    const image = running?.settings.containerImageSource;
    return image && running?.fileImage === fileImage && sameImageRepository(image, fileImage) ? image : fileImage;
}

function retagged(desired: DesiredService, current: CurrentService, changes: string[]) {
    const [wanted, running] = [desired.settings.containerImageSource, current.settings.containerImageSource];
    return (
        changes.length === 1 &&
        current.settings.sourceType === "CONTAINER" &&
        !!wanted &&
        !!running &&
        wanted !== running &&
        sameImageRepository(wanted, running)
    );
}

export function planService(
    desired: DesiredService,
    current: CurrentService | undefined,
    stackId: string,
): ServicePlan {
    const service = desired.name;
    const image = desired.fileImage
        ? { image: { file: desired.fileImage, deploys: String(desired.settings.containerImageSource) } }
        : {};
    if (!current) return { service, action: "create", changes: creationSummary(desired), ...image };
    const blocked = blockReason(desired, current, stackId);
    if (blocked) return { service, action: "blocked", changes: [], reason: blocked };
    const deploys = [
        ...settingChanges(desired.settings, current.settings, settingLabels),
        ...repositoryChange(desired, current),
        ...registryChange(desired, current),
        ...setChanges("port", desired.ports, current.ports, (port) => `${port.port}/${port.protocol.toLowerCase()}`),
        ...setChanges("domain", desired.domains, current.domains, domainKey, true),
        // The port changes at the rollout; the firewall follows the stored exposures by itself.
        ...exposureChanges(desired.exposures, current.exposures),
        ...builtInChange(desired, current),
        ...passwordChange(desired, current),
        ...addedVolumes(desired.volumes, current.volumes),
        ...setChanges("cron job", desired.cronJobs, current.cronJobs, (job) => job.name, true),
        ...variableChanges(desired.env, current.variables),
        // MySQL and MariaDB restart to serve the certificate themselves.
        ...(ownTls(desired) ? publicChange(desired, current) : []),
    ];
    const live = [
        ...volumeSizeChanges(desired, current),
        ...backupChange(desired.backup, current),
        ...settingChanges(desired.settings, current.settings, liveLabels),
        ...extensionChanges(desired.extensions, current.extensions),
        ...(ownTls(desired) ? [] : publicChange(desired, current)),
    ];
    const changes = [...deploys, ...live];
    if (!changes.length) return { service, action: "unchanged", changes, ...image };
    return {
        service,
        action: "update",
        changes,
        ...(deploys.length ? {} : { live: true }),
        ...(retagged(desired, current, changes) ? { tagOnly: true } : {}),
        ...image,
    };
}

type LatestDeployment = { status: string; gitCommitHash: string | null };

/** Whether both commits build the same is for their files to tell. */
export function runningCommit(latest: LatestDeployment | undefined, appChanged: boolean, commitSha: string) {
    if (appChanged || latest?.status !== "APPLIED" || latest.gitCommitHash === commitSha) return undefined;
    return latest.gitCommitHash ?? undefined;
}

/** Its id tells apart a new repository of the same name. */
function repositoryChange({ settings: wanted }: DesiredService, { settings: running }: CurrentService) {
    const identity = ["githubRepositoryId", "githubRepositoryOwner", "githubRepositoryName"] as const;
    if (!("githubRepositoryId" in wanted) || identity.every((key) => same(wanted[key], running[key]))) return [];
    const repository = (settings: ManagedSettings) =>
        settings.githubRepositoryOwner ? `${settings.githubRepositoryOwner}/${settings.githubRepositoryName}` : "none";
    const [before, after] = [repository(running), repository(wanted)];
    return [`repository: ${before} → ${after}${before === after ? " (another repository of that name)" : ""}`];
}

function registryChange(desired: DesiredService, current: CurrentService) {
    const wanted = desired.settings.containerRegistryConnectionId;
    if (wanted === undefined || same(wanted, current.settings.containerRegistryConnectionId)) return [];
    return [`registry: ${current.registry ?? "best match"} → ${desired.registry ?? "best match"}`];
}

function pullNote(check: Extract<ImageCheck, { image: unknown }>, named: boolean) {
    const connection = check.pull?.connection;
    const who = connection
        ? `pulled with Registry connection ${connection.name}${named ? "" : " (best match)"}`
        : "public image, needs no Registry connection";
    return check.server ? `${who}; checked from Server ${check.server}` : who;
}

/**
 * An image no Server could pull, or whose digest none could read, blocks it: a Server runs an image only by its digest.
 */
export function withImageCheck(
    plan: ServicePlan,
    desired: DesiredService,
    current: CurrentService | undefined,
    check: ImageCheck | undefined,
): ServicePlan {
    if (!check || plan.action === "blocked") return plan;
    if ("problem" in check) return { service: plan.service, action: "blocked", changes: [], reason: check.message };
    const noted = { ...plan, pull: pullNote(check, !!desired.settings.containerRegistryConnectionId) };
    const running = current?.imageDigest;
    const sameTag = current?.settings.containerImageSource === desired.settings.containerImageSource;
    if (!running || !sameTag || running === check.image.digest) return noted;
    const { live: _live, ...deploys } = noted;
    return {
        ...deploys,
        action: "update",
        changes: [
            ...plan.changes,
            `image ${desired.settings.containerImageSource} has a new digest: ${shortDigest(running)} → ${shortDigest(check.image.digest)}`,
        ],
    };
}

/** One the file drops stays in the database, so it is no change. */
function extensionChanges(desired: string[] = [], current: string[]) {
    const installed = new Set(current);
    return desired.filter((name) => !installed.has(name)).map((name) => `extension ${name} added`);
}

function ownTls(desired: DesiredService) {
    return desired.appType === "MYSQL" || desired.appType === "MARIADB";
}

function publicChange(desired: DesiredService, current: CurrentService) {
    if (desired.publicAccess === undefined || desired.publicAccess === current.publicAccess) return [];
    return [desired.publicAccess ? "public access on" : "public access off"];
}

/** Applying unlinks it from the file, and deletes it only when someone asks for that. */
export function planOrphan(current: CurrentService): ServicePlan {
    const hasData = current.appType !== "APP" || current.volumes.length > 0;
    return {
        service: current.name,
        action: "orphaned",
        changes: [
            `no longer in fastploy.yaml; applying unlinks it, and it keeps running${hasData ? " with its data" : ""} until you delete it`,
        ],
        hasData,
    };
}

function creationSummary(desired: DesiredService) {
    return [
        desired.engine
            ? `database ${desired.engine}`
            : desired.settings.containerImageSource
              ? `image ${desired.settings.containerImageSource}`
              : "built from the repository",
        ...(desired.server ? [`on Server ${desired.server}`] : []),
        ...addressSummary(desired),
        ...(desired.settings.protection === "TEAM" ? ["team login"] : []),
        ...(desired.passwordProtection ? [`a password for ${desired.passwordProtection.username}`] : []),
        ...(desired.volumes ?? []).map((volume) => `volume ${volume.containerMountPath}`),
        ...(desired.cronJobs ?? []).map((job) => `cron job ${job.name}`),
        ...(desired.backup ? [backupSummary(desired.backup)] : []),
        ...(desired.settings.connectionPooling ? ["a connection pooler"] : []),
        ...(desired.extensions ?? []).map((name) => `extension ${name}`),
        ...(desired.publicAccess ? ["public access over TLS"] : []),
    ];
}

function addressSummary(desired: DesiredService) {
    return [
        ...(desired.domains ?? []).map((appDomain) => `domain ${domainKey(appDomain)}`),
        ...(desired.generatedDomain === "assign" ? ["a public address on the platform domain"] : []),
        ...(desired.exposures ?? []).map(exposureText),
    ];
}

function kindBlock(desired: DesiredService, current: CurrentService) {
    if (current.appType === desired.appType) return versionBlock(desired, current);
    if (current.appType !== "APP" && desired.appType !== "APP")
        return `${desired.name} runs another database engine. Migrate the data to a new service instead.`;
    return `${desired.name} is ${current.appType === "APP" ? "an App" : "a database"} today. Use a new service name instead of changing its kind.`;
}

/** Moving it to another version is an upgrade of its data, not a setting. */
function versionBlock(desired: DesiredService, current: CurrentService) {
    if (!desired.engine || !desired.version || !current.version || desired.version === current.version)
        return undefined;
    const template = engineTemplate(desired.engine);
    const runs = (template && findDatabaseVersion(template, current.version)?.label) ?? current.version;
    const written = template ? fileVersionText(template, current.version) : current.version;
    return `${desired.name} runs ${runs}. Write ${desired.engine}@${written}: changing the version upgrades the data, which its Version settings in the dashboard do, not fastploy.yaml.`;
}

function volumeBlock(desired: DesiredService, current: CurrentService) {
    for (const volume of desired.volumes ?? []) {
        const existing = current.volumes.find(
            ({ containerMountPath }) => containerMountPath === volume.containerMountPath,
        );
        if (!existing) continue;
        if (volume.size < existing.size)
            return `Volume ${volume.containerMountPath} cannot shrink from ${formatMegabytes(existing.size)}. Create a new Volume and move the data.`;
        if (volume.sharedAccess !== existing.sharedAccess)
            return `Volume ${volume.containerMountPath} cannot change whether replicas share it. Create a new Volume at another path, move the data, then remove this one.`;
    }
    if (!desired.volumes || current.appType !== "APP") return undefined;
    const kept = new Set(desired.volumes.map(({ containerMountPath }) => containerMountPath));
    const removed = current.volumes.find(({ containerMountPath }) => !kept.has(containerMountPath));
    return removed
        ? `Removing Volume ${removed.containerMountPath} deletes its data. Delete it in the dashboard, then remove it from the file.`
        : undefined;
}

function dataVolumeBlock(desired: DesiredService, current: CurrentService) {
    const dataVolume = current.volumes[0];
    if (desired.dataVolumeSize !== undefined && dataVolume && desired.dataVolumeSize < dataVolume.size)
        return `The database volume cannot shrink from ${formatMegabytes(dataVolume.size)}.`;
    return undefined;
}

function blockReason(desired: DesiredService, current: CurrentService, stackId: string) {
    if (current.stack && current.stack.id !== stackId)
        return `An App named ${desired.name} belongs to Stack ${current.stack.name}. Rename the service or remove it from that Stack.`;
    return kindBlock(desired, current) ?? volumeBlock(desired, current) ?? dataVolumeBlock(desired, current);
}

function settingChanges(
    desired: ManagedSettings,
    current: Required<ManagedSettings>,
    labels: [keyof ManagedSettings, string][],
): string[] {
    const changed = new Map<string, string>();
    for (const [key, label] of labels) {
        if (!(key in desired) || sameSetting(key, desired[key], current[key])) continue;
        const text = settingText(key, label, current[key], desired[key]);
        if (text) changed.set(label, text);
    }
    return [...changed.values()];
}

function settingText(key: keyof ManagedSettings, label: string, before: unknown, after: unknown) {
    if (quiet.has(key)) return `${label} changes`;
    if (Array.isArray(before) || Array.isArray(after)) return listChange(label, before, after);
    if (key === "startCommand" && (before === "" || after === ""))
        return `${label}: ${argsText(before)} → ${argsText(after)}`;
    return `${label}: ${show(before, units[key])} → ${show(after, units[key])}`;
}

function argsText(value: unknown) {
    return value === "" ? "[]" : show(value);
}

/** Only a new order is no change. */
function listChange(label: string, before: unknown, after: unknown) {
    const text = listChangeText(Array.isArray(before) ? before : [], Array.isArray(after) ? after : []);
    return text ? `${label}: ${text}` : undefined;
}

function setChanges<T>(
    noun: string,
    desired: T[] | undefined,
    current: T[],
    key: (item: T) => string,
    compare = false,
) {
    if (!desired) return [];
    const before = new Map(current.map((item) => [key(item), item]));
    const after = new Map(desired.map((item) => [key(item), item]));
    return [
        ...[...after.keys()].filter((name) => !before.has(name)).map((name) => `${noun} ${name} added`),
        ...[...before.keys()].filter((name) => !after.has(name)).map((name) => `${noun} ${name} removed`),
        ...(compare
            ? [...after.entries()]
                  .filter(([name, item]) => before.has(name) && !same(item, before.get(name)))
                  .map(([name]) => `${noun} ${name} changes`)
            : []),
    ];
}

export const exposureKey = ({ publicPort, port, protocol }: { publicPort?: number; port: number; protocol: string }) =>
    publicPort === undefined ? `new ${port}/${protocol.toLowerCase()}` : `${publicPort}/${protocol.toLowerCase()}`;
const KEEPS_CLIENT_ADDRESS = "keeping client addresses, so it answers only on the Servers running a replica";

function exposureText(exposure: ExposureSpec) {
    const number = exposure.publicPort ?? "a free port";
    return `expose ${number}/${exposure.protocol.toLowerCase()} → ${exposure.port}${exposure.keepClientAddress ? `, ${KEEPS_CLIENT_ADDRESS}` : ""}`;
}

/** So a number Fastploy picked stays across applies. */
export function withKeptPublicPorts(
    desired: ExposureSpec[],
    stored: { port: number; publicPort: number; protocol: string }[],
): ExposureSpec[] {
    const named = new Set(desired.filter(({ publicPort }) => publicPort !== undefined).map(exposureKey));
    const free = stored.filter((exposure) => !named.has(exposureKey(exposure)));
    return desired.map((exposure) => {
        if (exposure.publicPort !== undefined) return exposure;
        const index = free.findIndex(({ port, protocol }) => port === exposure.port && protocol === exposure.protocol);
        if (index < 0) return exposure;
        const [kept] = free.splice(index, 1);
        return { ...exposure, publicPort: kept.publicPort };
    });
}

function exposureChanges(wanted: ExposureSpec[] | undefined, current: CurrentService["exposures"]) {
    if (!wanted) return [];
    const desired = withKeptPublicPorts(wanted, current);
    const before = new Map(current.map((exposure) => [exposureKey(exposure), exposure]));
    const after = new Set(desired.map(exposureKey));
    return [
        ...desired.flatMap((exposure) => {
            const existing = before.get(exposureKey(exposure));
            if (!existing) return [`${exposureText(exposure)} added`];
            if (existing.port === exposure.port && existing.keepClientAddress === exposure.keepClientAddress) return [];
            return [`${exposureText(existing)} becomes ${exposureText(exposure)}`];
        }),
        ...current
            .filter((exposure) => !after.has(exposureKey(exposure)))
            .map((exposure) => `${exposureText(exposure)} removed`),
    ];
}

export type TakenPorts = Map<number, { appId: string; protocol: string }[]>;

/** Over either protocol. */
export function withPublicPorts(plan: ServicePlan, desired: DesiredService, taken: TakenPorts): ServicePlan {
    if (plan.action === "blocked") return plan;
    const reason = (desired.exposures ?? [])
        .map(({ publicPort, protocol }) =>
            publicPort === undefined
                ? undefined
                : publicPortConflict({ appId: "", port: publicPort, protocol }, taken.get(publicPort) ?? []),
        )
        .find(Boolean);
    return reason ? { service: plan.service, action: "blocked", changes: [], reason } : plan;
}

function builtInChange({ generatedDomain, domains }: DesiredService, current: CurrentService) {
    if (generatedDomain === "remove")
        return current.generatedDomains
            .filter((hostname) => !domains?.some((appDomain) => appDomain.hostname === hostname))
            .map((hostname) => `generated domain ${hostname} removed`);
    return generatedDomain === "assign" && current.domains.length === 0 && current.generatedDomains.length === 0
        ? ["gets a public address on the platform domain"]
        : [];
}

export function hasOnlyCredential(
    basicAuths: CurrentService["basicAuths"],
    wanted: NonNullable<DesiredService["passwordProtection"]>,
) {
    const [only, ...others] = basicAuths;
    return !others.length && only?.username === wanted.username && only.passwordVariable === wanted.secret;
}

/** By name only. */
function passwordChange({ passwordProtection: wanted }: DesiredService, { basicAuths }: CurrentService) {
    if (!wanted || hasOnlyCredential(basicAuths, wanted)) return [];
    const credential = ({ username, passwordVariable }: CurrentService["basicAuths"][number]) =>
        passwordVariable ? `${username} from ${passwordVariable}` : `${username} with a dashboard password`;
    return [`password: ${basicAuths.map(credential).join(", ") || "none"} → ${wanted.username} from ${wanted.secret}`];
}

function addedVolumes(desired: VolumeSpec[] | undefined, current: CurrentService["volumes"]) {
    const mounted = new Set(current.map(({ containerMountPath }) => containerMountPath));
    return (desired ?? [])
        .filter(({ containerMountPath }) => !mounted.has(containerMountPath))
        .map(({ containerMountPath }) => `volume ${containerMountPath} added`);
}

/** Its Server grows a Volume while the service runs. */
function volumeSizeChanges(desired: DesiredService, current: CurrentService) {
    const wanted = new Map((desired.volumes ?? []).map((volume) => [volume.containerMountPath, volume]));
    const [data] = current.volumes;
    return [
        ...current.volumes.flatMap((volume) => {
            const { containerMountPath } = volume;
            return sizeChanges(`volume ${containerMountPath}`, wanted.get(containerMountPath) ?? {}, volume);
        }),
        ...(data
            ? sizeChanges("database volume", { size: desired.dataVolumeSize, maxSize: desired.dataVolumeMax }, data)
            : []),
    ];
}

function sizeChanges(
    volume: string,
    desired: { size?: number; maxSize?: number },
    current: { size: number; maxSize: number },
) {
    const { size = current.size, maxSize = current.maxSize } = desired;
    return [
        ...(size === current.size ? [] : [`${volume}: ${formatMegabytes(current.size)} → ${formatMegabytes(size)}`]),
        ...(maxSize === current.maxSize
            ? []
            : [`${volume} grows to at most: ${formatMegabytes(current.maxSize)} → ${formatMegabytes(maxSize)}`]),
    ];
}

/** The file leaves the other schedule as it is. */
function backupChange(desired: DesiredBackup | false | undefined, service: CurrentService) {
    if (desired === undefined) return [];
    if (desired === false) return service.backup?.enabled || service.continuousBackup?.enabled ? ["backups off"] : [];
    // The default only starts a schedule; one that exists keeps what the dashboard set.
    if (desired.byDefault && (service.backup || service.continuousBackup)) return [];
    const current = managedBackup(desired, service);
    return current ? scheduleChange(desired, current) : [backupSummary(desired)];
}

function managedBackup(desired: DesiredBackup, service: CurrentService) {
    if (desired.continuous) return service.continuousBackup;
    return service.backup?.continuous ? undefined : service.backup;
}

function scheduleChange(desired: DesiredBackup, { enabled, ...stored }: BackupSpec & { enabled: boolean }) {
    // A file that names no storage leaves the schedule where it is.
    const wanted = { ...desired, storage: desired.storage ?? stored.storage };
    // A schedule keeps its storage, so a new one starts and the old one is turned off with its Backups.
    if (wanted.storage !== stored.storage)
        return [`backups move: ${backupSummary(wanted)}; the old schedule is turned off and keeps its Backups`];
    const timing = ({ schedule, retentionCount, retentionDays }: BackupSpec) => ({
        schedule,
        retentionCount,
        retentionDays,
    });
    if (!same(timing(wanted), timing(stored))) return [`backups change: ${backupSummary(wanted)}`];
    return enabled ? [] : [`backups on: ${backupSummary(wanted)}`];
}

function backupSummary({
    schedule,
    retentionCount,
    retentionDays,
    storage,
    defaultStorage,
    continuous,
}: DesiredBackup) {
    const keep = retentionDays ? `keep ${retentionDays} days` : `keep ${retentionCount}`;
    const where = storage ?? defaultStorage;
    return `backups ${schedule} UTC, ${keep}${continuous ? ", continuous" : ""}${where ? `, to ${where}` : ""}`;
}

function variableChanges(desired: Record<string, string>, current: Record<string, string>) {
    return Object.entries(desired)
        .filter(([name, value]) => current[name] !== value)
        .map(([name]) => (Object.hasOwn(current, name) ? `env ${name} changes` : `env ${name} added`));
}
