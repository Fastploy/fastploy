import { type AppConfiguration, composePlatformConfigurationZodModel } from "@/shared/model/app-configuration.model";
import type { StackIssue } from "@/shared/model/stack.model";
import { MAX_STOP_GRACE_SECONDS, STOP_SIGNALS, stopSignalZodModel } from "@/shared/model/stop-signal.model";
import { commandWords } from "@/shared/utils/command-words.utils";

type RecordValue = Record<string, unknown>;
function composeRecord(value: unknown): RecordValue | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value))
        : undefined;
}

export function validateComposeKeys(value: RecordValue, supported: string[], path: string, issues: StackIssue[]) {
    const supportedKeys = new Set(supported);
    for (const key of Object.keys(value)) {
        if (supportedKeys.has(key) || key.startsWith("x-")) continue;
        issues.push({
            severity: "ERROR",
            code: "UNSUPPORTED_OPTION",
            path: `${path}.${key}`,
            message: `Remove ${path}.${key}: it isn't supported. Use the matching App setting instead.`,
        });
    }
}

export function composeServiceCommand(value: RecordValue, serviceName: string, issues: StackIssue[]) {
    const parse = (item: unknown): string[] | null => {
        if (item == null) return null;
        if (typeof item === "string") return commandWords(item);
        if (Array.isArray(item) && item.every((part) => typeof part === "string")) return item;
        throw new Error("Commands must be strings or arrays of strings.");
    };
    try {
        const entrypoint = parse(value.entrypoint);
        const args = parse(value.command) ?? (entrypoint !== null ? [] : null);
        if (entrypoint?.length === 0 && !args?.length)
            throw new Error("An empty entrypoint requires an explicit command to run.");
        if (entrypoint === null && args?.length === 0)
            throw new Error("An empty command needs an explicit entrypoint.");
        return { entrypoint, arguments: args };
    } catch (error) {
        issues.push({
            severity: "ERROR",
            code: "INVALID_COMMAND",
            serviceName,
            message: error instanceof Error ? error.message : "Invalid command.",
        });
        return { entrypoint: null, arguments: null };
    }
}

const DATABASE_IMAGES = new Map<string, AppConfiguration["appType"]>([
    ["postgres", "POSTGRES"],
    ["mysql", "MYSQL"],
    ["mariadb", "MARIADB"],
    ["mongo", "MONGODB"],
    ["clickhouse", "CLICKHOUSE"],
    ["clickhouse/clickhouse-server", "CLICKHOUSE"],
    ["redis", "REDIS"],
]);

function databaseType(image: string | undefined): AppConfiguration["appType"] {
    const name = image
        ?.replace(/^(?:docker\.io\/)?library\//, "")
        .replace(/^docker\.io\//, "")
        .split(/[:@]/)[0];
    return (name && DATABASE_IMAGES.get(name)) || "APP";
}

function durationSeconds(value: unknown, fallback: number, what = "Health Check"): number {
    if (value == null) return fallback;
    if (typeof value !== "string") throw new Error(`${what} durations must include a unit, such as 30s.`);
    const parts = [...value.matchAll(/(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)/g)];
    if (!parts.length || parts.map((part) => part[0]).join("") !== value) throw new Error(`Invalid ${what} duration.`);
    const units: Record<string, number> = { ns: 1e-9, us: 1e-6, µs: 1e-6, ms: 0.001, s: 1, m: 60, h: 3600 };
    return Math.ceil(parts.reduce((sum, part) => sum + Number(part[1]) * units[part[2]], 0));
}

function healthConfiguration(raw: unknown): AppConfiguration {
    const value = composeRecord(raw);
    if (!value) return {};
    if (value.disable === true || (Array.isArray(value.test) && value.test[0] === "NONE"))
        return { healthCheckCommand: null, healthChechHttpGetPath: null, healthCheckTcpPort: null };
    const command = healthCommand(value.test);
    const failureThreshold = healthFailureThreshold(value);
    return {
        healthCheckCommand: JSON.stringify(command),
        healthChechHttpGetPath: null,
        healthCheckTcpPort: null,
        healthCheckPeriodSeconds: Math.max(1, durationSeconds(value.interval, 30)),
        healthCheckTimeoutSeconds: Math.max(1, durationSeconds(value.timeout, 30)),
        healthCheckStartPeriodSeconds: durationSeconds(value.start_period, 0),
        // Docker's default start interval.
        healthCheckStartIntervalSeconds: Math.max(1, durationSeconds(value.start_interval, 5)),
        healthCheckFailureThreshold: failureThreshold,
    };
}

function healthCommand(raw: unknown): string[] {
    const test = typeof raw === "string" ? ["CMD-SHELL", raw] : raw;
    if (!Array.isArray(test) || !test.every((part) => typeof part === "string") || test.length < 2)
        throw new Error("Health Check requires CMD or CMD-SHELL and a command.");
    const command =
        test[0] === "CMD"
            ? test.slice(1)
            : test[0] === "CMD-SHELL" && test.length === 2
              ? ["/bin/sh", "-c", test[1]]
              : undefined;
    if (!command) throw new Error("Health Check requires CMD or CMD-SHELL and a command.");
    return command;
}

function healthFailureThreshold(value: RecordValue): number {
    const failureThreshold = value.retries == null ? 3 : Number(value.retries);
    if (!Number.isInteger(failureThreshold) || failureThreshold < 1)
        throw new Error("Health Check retries must be a positive integer.");
    return failureThreshold;
}

export function composeServiceConfiguration(
    value: RecordValue,
    image: string | undefined,
    serviceName: string,
    issues: StackIssue[],
) {
    reportServiceMetadata(value, serviceName, issues);
    const { volumes, ...platform } = platformConfiguration(value, serviceName, issues);
    const configuration: AppConfiguration = { appType: databaseType(image), ...platform };
    applyHealthConfiguration(value, configuration, serviceName, issues);
    applyStopConfiguration(value, configuration, serviceName, issues);
    applyUserConfiguration(value, configuration, serviceName, issues);
    const dependencyConditions = serviceDependencies(value, serviceName, issues);
    if (value.restart === "no" || value.restart === "on-failure")
        issues.push({
            severity: "ERROR",
            code: "UNSUPPORTED_RESTART",
            serviceName,
            message: "Remove restart: Apps always restart. Use a cron job for one-off work.",
        });
    return { configuration, volumes, dependencyConditions };
}

function reportServiceMetadata(value: RecordValue, serviceName: string, issues: StackIssue[]) {
    for (const key of ["hostname", "container_name"])
        if (value[key] != null && value[key] !== serviceName)
            issues.push({
                severity: "ERROR",
                code: "UNSUPPORTED_HOSTNAME",
                serviceName,
                message: `Remove ${key}: other Apps reach this one as ${serviceName}.`,
            });
    if (value.labels)
        issues.push({
            severity: "WARNING",
            code: "LABELS_REVIEW",
            serviceName,
            message: "Labels are ignored. Set domains and other options in the App's settings.",
        });
}

function platformConfiguration(value: RecordValue, serviceName: string, issues: StackIssue[]) {
    const parsed = composePlatformConfigurationZodModel.safeParse(value["x-fastploy"] ?? {});
    if (!parsed.success)
        for (const issue of parsed.error.issues)
            issues.push({
                severity: "ERROR",
                code: "INVALID_PLATFORM_SETTING",
                serviceName,
                path: `services.${serviceName}.x-fastploy.${issue.path.join(".")}`,
                message: issue.message,
            });
    return parsed.success ? parsed.data : {};
}

function applyHealthConfiguration(
    value: RecordValue,
    configuration: AppConfiguration,
    serviceName: string,
    issues: StackIssue[],
) {
    try {
        Object.assign(configuration, healthConfiguration(value.healthcheck));
    } catch (error) {
        issues.push({
            severity: "ERROR",
            code: "INVALID_HEALTHCHECK",
            serviceName,
            message: error instanceof Error ? error.message : "Invalid Health Check.",
        });
    }
}

/** As Docker reads a stop signal. */
function stopSignal(raw: unknown): AppConfiguration["stopSignal"] {
    const text = String(raw).trim().toUpperCase();
    const signal = /^\d+$/.test(text)
        ? STOP_SIGNALS[Number(text) - 1]
        : STOP_SIGNALS.find((name) => name === text || name === `SIG${text}`);
    if (!signal) throw new Error(`stop_signal ${String(raw)} isn't a Linux signal. Use a name such as SIGINT.`);
    const parsed = stopSignalZodModel.safeParse(signal);
    if (!parsed.success)
        throw new Error(
            `stop_signal ${signal} can't stop a service on Fastploy. Remove it, and set stop_grace_period to stop the service sooner.`,
        );
    return parsed.data;
}

function stopGracePeriod(raw: unknown) {
    const seconds = Math.max(1, durationSeconds(raw, 0, "stop_grace_period"));
    if (seconds > MAX_STOP_GRACE_SECONDS)
        throw new Error("stop_grace_period can be at most 5m: a Server's drain and a rollout wait for it.");
    return seconds;
}

/** Without them the image's own stop signal applies, as on Docker. */
function applyStopConfiguration(
    value: RecordValue,
    configuration: AppConfiguration,
    serviceName: string,
    issues: StackIssue[],
) {
    try {
        if (value.stop_signal != null) configuration.stopSignal = stopSignal(value.stop_signal);
        if (value.stop_grace_period != null)
            configuration.stopGracePeriodSeconds = stopGracePeriod(value.stop_grace_period);
    } catch (error) {
        issues.push({
            severity: "ERROR",
            code: "INVALID_STOP_SETTING",
            serviceName,
            message: error instanceof Error ? error.message : "Invalid stop setting.",
        });
    }
}

function applyUserConfiguration(
    value: RecordValue,
    configuration: AppConfiguration,
    serviceName: string,
    issues: StackIssue[],
) {
    if (value.user !== undefined) {
        const parts = String(value.user).split(":");
        if (parts.length > 2 || parts.some((part) => !/^\d+$/.test(part)))
            issues.push({
                severity: "ERROR",
                code: "INVALID_USER",
                serviceName,
                message: "Use numeric user and group IDs, such as 1000:1000.",
            });
        else {
            configuration.securityContextRunAsUser = Number(parts[0]);
            if (parts[1]) configuration.securityContextRunAsGroup = Number(parts[1]);
        }
    }
}

function serviceDependencies(value: RecordValue, serviceName: string, issues: StackIssue[]) {
    const dependencyConditions: Record<string, "service_started" | "service_healthy"> = {};
    for (const [name, raw] of Object.entries(composeRecord(value.depends_on) ?? {})) {
        const dependency = composeRecord(raw);
        const condition = dependency?.condition ?? "service_started";
        if (condition !== "service_started" && condition !== "service_healthy")
            issues.push({
                severity: "ERROR",
                code: "UNSUPPORTED_DEPENDENCY",
                serviceName,
                message: `${name} requires a one-off job. Successful-completion dependencies cannot run as continuously restarting Apps.`,
            });
        else dependencyConditions[name] = condition;
        if (dependency?.required === false || dependency?.restart === true)
            issues.push({
                severity: "ERROR",
                code: "UNSUPPORTED_DEPENDENCY",
                serviceName,
                message:
                    "Optional dependencies and dependent restarts need explicit configuration; they cannot be ignored.",
            });
    }
    return dependencyConditions;
}

export function composeServiceNetworks(
    raw: unknown,
    definitions: RecordValue,
    serviceName: string,
    issues: StackIssue[],
) {
    const names =
        raw == null
            ? ["default"]
            : Array.isArray(raw)
              ? raw.filter((name): name is string => typeof name === "string")
              : Object.keys(composeRecord(raw) ?? {});
    if (!names.length)
        issues.push({
            severity: "ERROR",
            code: "INVALID_NETWORK",
            serviceName,
            message: "Add at least one network to this service.",
        });
    for (const name of names) {
        if (name !== "default" && !Object.hasOwn(definitions, name))
            issues.push({
                severity: "ERROR",
                code: "UNKNOWN_NETWORK",
                serviceName,
                message: `Declare network ${name} under networks, or remove it here.`,
            });
        const network = composeRecord(definitions[name]);
        if (network) validateComposeKeys(network, ["internal", "labels"], `networks.${name}`, issues);
        const membership = composeRecord(composeRecord(raw)?.[name]);
        if (membership) validateComposeKeys(membership, [], `services.${serviceName}.networks.${name}`, issues);
    }
    return {
        names,
        internal: names.length > 0 && names.every((name) => composeRecord(definitions[name])?.internal === true),
    };
}
