import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import type { StagedChange } from "@/shared/model/staged-change.model";
import { listChangeText } from "@/shared/utils/list-change.utils";
import { configurationText } from "../deployments/app-pending-changes.utils";

export type Revert =
    | { kind: "settings"; values: Record<string, unknown> }
    | { kind: "vault"; vaultSelection: string; vaultKeys: string[] }
    | { kind: "variable"; name: string; value: string | null }
    | { kind: "addPort"; port: number; protocol: string }
    | { kind: "deletePort"; id: string }
    | { kind: "deleteVolume"; id: string }
    | { kind: "saveFileMount"; id?: string; containerMountPath: string; content: string }
    | { kind: "deleteFileMount"; id: string };

export type StagedEntry = { change: StagedChange; revert?: Revert };

type App = AppExecutionModel;
type Variables = Record<string, string>;
/** `undefined` keeps it hidden. */
type Format = (value: unknown) => string | undefined;

const hidden: Format = () => undefined;
const lookup =
    (labels: Record<string, string>): Format =>
    (value) =>
        labels[String(value)] ?? String(value);
const enumLabel: Format = (value) => {
    const words = String(value).toLowerCase().replaceAll("_", " ");
    return words.charAt(0).toUpperCase() + words.slice(1);
};
const cores: Format = (value) => `${Number(value) / 1000} cores`;
const megabytes: Format = (value) =>
    Number(value) >= 1024 ? `${Number((Number(value) / 1024).toFixed(2))} GB` : `${Number(value)} MB`;
const seconds: Format = (value) => `${Number(value)} s`;
const percent: Format = (value) => `${Number(value)}%`;

const TRAFFIC = lookup({
    ALLOW_ALL: "Open",
    ENVIRONMENT_ONLY: "This Environment",
    INTERNET_ONLY: "Internet only",
    DENY_ALL: "Closed",
});

const SETTINGS: Record<string, [label: string, format?: Format]> = {
    sourceType: ["Source", lookup({ GITHUB: "GitHub", GIT: "Git", GIT_SSH: "Git over SSH", CONTAINER: "Image" })],
    containerImageSource: ["Image"],
    gitUrl: ["Repository"],
    gitBranch: ["Branch"],
    githubRepositoryId: ["GitHub repository", hidden],
    githubAppInstallationId: ["GitHub account", hidden],
    gitConnectionId: ["Git Connection", hidden],
    containerRegistryConnectionId: ["Container Registry", hidden],
    buildMethod: ["Build", lookup({ AUTOMATIC: "Automatic build", DOCKERFILE: "Dockerfile" })],
    dockerfilePath: ["Dockerfile path"],
    dockerBuildContext: ["Build context"],
    dockerBuildTarget: ["Build target"],
    dockerBuildArgs: ["Build arguments", hidden],
    rootDirectory: ["Root directory"],
    buildVariableNames: ["Used at build", (value) => (value as string[]).join(", ") || "None"],
    replicas: ["Replicas"],
    cpuLimit: ["CPU cap", cores],
    cpuReservation: ["Reserved CPU", cores],
    memoryLimit: ["Memory cap", megabytes],
    memoryReservation: ["Reserved memory", megabytes],
    autoscalingEnabled: ["Autoscaling"],
    autoscalingMinReplicas: ["Fewest Replicas"],
    autoscalingMaxReplicas: ["Most Replicas"],
    autoscalingCpuUtilization: ["Target CPU use", percent],
    availabilityMode: ["Availability", enumLabel],
    appType: ["App type", enumLabel],
    containerCommand: ["Start command"],
    containerArgs: ["Command arguments"],
    containerEntrypointJson: ["Entrypoint"],
    preDeployCommand: ["Pre-deploy command"],
    preDeployBackup: ["Back up before pre-deploy"],
    securityContextRunAsUser: ["Run as user"],
    securityContextRunAsGroup: ["Run as group"],
    securityContextFsGroup: ["File system group"],
    securityContextPrivileged: ["Privileged"],
    stopSignal: ["Stop signal"],
    stopGracePeriodSeconds: ["Time to stop", seconds],
    healthCheckCommand: ["Health check command"],
    healthChechHttpGetPath: ["Health check path"],
    healthCheckHttpScheme: ["Health check scheme"],
    healthCheckHttpHeadersJson: ["Health check headers", hidden],
    healthCheckHttpPort: ["Health check port"],
    healthCheckTcpPort: ["Health check TCP port"],
    healthCheckPeriodSeconds: ["Health check interval", seconds],
    healthCheckTimeoutSeconds: ["Health check timeout", seconds],
    healthCheckFailureThreshold: ["Failures before restart"],
    healthCheckStartPeriodSeconds: ["Start period", seconds],
    healthCheckStartIntervalSeconds: ["Start period interval", seconds],
    inboundTraffic: ["Inbound traffic", TRAFFIC],
    outboundTraffic: ["Outbound traffic", TRAFFIC],
};

/** These columns only make sense together, so they go back together. */
const SOURCE_FIELDS = [
    "sourceType",
    "containerImageSource",
    "gitUrl",
    "gitBranch",
    "githubRepositoryId",
    "githubAppInstallationId",
    "githubRepositoryOwner",
    "githubRepositoryName",
    "gitConnectionId",
    "containerRegistryConnectionId",
];

const read = (app: App, field: string) => (app as unknown as Record<string, unknown>)[field] ?? null;
const same = (left: unknown, right: unknown) => configurationText(left) === configurationText(right);

function show(value: unknown, format: Format = String) {
    if (format === hidden) return undefined;
    if (value === null || value === "") return "Not set";
    if (typeof value === "boolean") return value ? "On" : "Off";
    return format(value);
}

const entry = (change: Omit<StagedChange, "discardable" | "destructive">, revert?: Revert, destructive = false) => ({
    change: { ...change, discardable: !!revert, destructive },
    revert,
});

function settingChanges(current: App, previous: App): StagedEntry[] {
    return Object.entries(SETTINGS).flatMap(([field, [label, format]]) => {
        const before = read(previous, field);
        const after = read(current, field);
        if (same(before, after)) return [];
        const fields = SOURCE_FIELDS.includes(field) ? SOURCE_FIELDS : [field];
        const values = Object.fromEntries(fields.map((name) => [name, read(previous, name)]));
        return [
            entry(
                {
                    key: `setting:${field}`,
                    label,
                    kind: "changed",
                    ...(listChange(before, after) ?? { before: show(before, format), after: show(after, format) }),
                },
                { kind: "settings", values },
            ),
        ];
    });
}

function listChange(before: unknown, after: unknown) {
    if (!Array.isArray(before) || !Array.isArray(after)) return undefined;
    const text = listChangeText(before, after);
    return text ? { after: text } : undefined;
}

const vaultText = ({ vaultSelection, vaultKeys }: App) => {
    if (vaultSelection === "SELECTED") return vaultKeys.join(", ") || "No keys";
    return vaultSelection === "NONE" ? "None" : "All keys";
};

function vaultChanges(current: App, previous: App): StagedEntry[] {
    if (same([current.vaultSelection, current.vaultKeys], [previous.vaultSelection, previous.vaultKeys])) return [];
    const { vaultSelection, vaultKeys } = previous;
    return [
        entry(
            {
                key: "vault",
                label: "Zeeli Vault keys",
                kind: "changed",
                ...((current.vaultSelection === "SELECTED" &&
                    previous.vaultSelection === "SELECTED" &&
                    listChange(previous.vaultKeys, current.vaultKeys)) || {
                    before: vaultText(previous),
                    after: vaultText(current),
                }),
            },
            { kind: "vault", vaultSelection, vaultKeys },
        ),
    ];
}

function namesChanged(current: Variables, previous: Variables) {
    return [...new Set([...Object.keys(previous), ...Object.keys(current)])]
        .sort()
        .flatMap((name): [string, StagedChange["kind"]][] => {
            if (!Object.hasOwn(previous, name)) return [[name, "added"]];
            if (!Object.hasOwn(current, name)) return [[name, "removed"]];
            return current[name] === previous[name] ? [] : [[name, "changed"]];
        });
}

/** Variables by name only: their values never reach Review. */
function variableChanges(current: App, previous: App): StagedEntry[] {
    const own = namesChanged(current.variables, previous.variables).map(([name, kind]) =>
        entry(
            { key: `variable:${name}`, label: `Variable ${name}`, kind },
            { kind: "variable", name, value: previous.variables[name] ?? null },
        ),
    );
    const shared = namesChanged(
        current.environment.sharedVariables ?? {},
        previous.environment.sharedVariables ?? {},
    ).map(([name, kind]) => entry({ key: `shared:${name}`, label: `Shared variable ${name}`, kind }));
    const before = previous.environment.serviceVariables ?? {};
    const after = current.environment.serviceVariables ?? {};
    const services = [...new Set([...Object.keys(before), ...Object.keys(after)])]
        .sort()
        .filter((service) => !same(before[service], after[service]))
        .map((service) => entry({ key: `service:${service}`, label: `Variables from ${service}`, kind: "changed" }));
    return [...own, ...shared, ...services];
}

const portKey = ({ port, protocol }: { port: number; protocol: string }) => `${port}/${protocol}`;

function portChanges(current: App, previous: App): StagedEntry[] {
    const before = new Set(previous.appPorts.map(portKey));
    const after = new Set(current.appPorts.map(portKey));
    return [
        ...current.appPorts
            .filter((port) => !before.has(portKey(port)))
            .map((port) =>
                entry(
                    { key: `port:${portKey(port)}`, label: `Port ${portKey(port)}`, kind: "added" },
                    { kind: "deletePort", id: port.id },
                ),
            ),
        ...previous.appPorts
            .filter((port) => !after.has(portKey(port)))
            .map(({ port, protocol }) =>
                entry(
                    { key: `port:${port}/${protocol}`, label: `Port ${port}/${protocol}`, kind: "removed" },
                    { kind: "addPort", port, protocol },
                ),
            ),
    ];
}

type Volume = App["appVolumes"][number];
const volumeText = ({ containerMountPath, size, readOnly, sharedAccess }: Volume) =>
    [containerMountPath, megabytes(size), sharedAccess && "Shared", readOnly && "Read-only"]
        .filter(Boolean)
        .join(" · ");
const volumeShape = ({ containerMountPath, size, readOnly, sharedAccess, sharedVolumeId }: Volume) => ({
    containerMountPath,
    size,
    readOnly,
    sharedAccess,
    sharedVolumeId,
});

/**
 * A Volume removed or resized since cannot be put back from here: its data is the running Deployment's until the next
 * deploy.
 */
function volumeChanges(current: App, previous: App): StagedEntry[] {
    const before = new Map(previous.appVolumes.map((volume) => [volume.id, volume]));
    const after = new Map(current.appVolumes.map((volume) => [volume.id, volume]));
    const label = (volume: Volume) => `Volume ${volume.containerMountPath}`;
    return [
        ...current.appVolumes.flatMap((volume) => {
            const old = before.get(volume.id);
            if (!old)
                return [
                    entry(
                        { key: `volume:${volume.id}`, label: label(volume), kind: "added", after: volumeText(volume) },
                        { kind: "deleteVolume", id: volume.id },
                        true,
                    ),
                ];
            if (same(volumeShape(old), volumeShape(volume))) return [];
            const text = { before: volumeText(old), after: volumeText(volume) };
            return [entry({ key: `volume:${volume.id}`, label: label(volume), kind: "changed", ...text })];
        }),
        ...previous.appVolumes
            .filter(({ id }) => !after.has(id))
            .map((volume) =>
                entry({
                    key: `volume:${volume.id}`,
                    label: label(volume),
                    kind: "removed",
                    before: volumeText(volume),
                }),
            ),
    ];
}

/** Files by path only, as their contents may be credentials. */
function fileChanges(current: App, previous: App): StagedEntry[] {
    const before = new Map(previous.appFileMounts.map((file) => [file.id, file]));
    const after = new Set(current.appFileMounts.map(({ id }) => id));
    const label = (path: string) => `File ${path}`;
    return [
        ...current.appFileMounts.flatMap((file) => {
            const old = before.get(file.id);
            if (!old)
                return [
                    entry(
                        { key: `file:${file.id}`, label: label(file.containerMountPath), kind: "added" },
                        { kind: "deleteFileMount", id: file.id },
                        true,
                    ),
                ];
            if (old.content === file.content && old.containerMountPath === file.containerMountPath) return [];
            const { id, containerMountPath, content } = old;
            return [
                entry(
                    { key: `file:${id}`, label: label(containerMountPath), kind: "changed" },
                    { kind: "saveFileMount", id, containerMountPath, content },
                ),
            ];
        }),
        ...previous.appFileMounts
            .filter(({ id }) => !after.has(id))
            .map(({ id, containerMountPath, content }) =>
                entry(
                    { key: `file:${id}`, label: label(containerMountPath), kind: "removed" },
                    { kind: "saveFileMount", containerMountPath, content },
                ),
            ),
    ];
}

/**
 * Hostnames, public access, protection and TCP/UDP ports are live as soon as they are saved, so they never wait here.
 */
export function stagedChanges(current: App, previous: App): StagedEntry[] {
    return [
        ...settingChanges(current, previous),
        ...vaultChanges(current, previous),
        ...variableChanges(current, previous),
        ...portChanges(current, previous),
        ...volumeChanges(current, previous),
        ...fileChanges(current, previous),
    ];
}
