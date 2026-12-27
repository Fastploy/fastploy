import { createHash } from "node:crypto";
import * as z from "zod";
import type { AgentProbe, AgentRuntimeSpec } from "@/shared/agent-protocol/v1/runtime";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { stopSignalZodModel } from "@/shared/model/stop-signal.model";
import { rollsWithoutDowntime } from "@/shared/model/volume-edit.model";
import { commandWords } from "@/shared/utils/command-words.utils";
import { canonicalImage } from "@/shared/utils/image-reference.utils";
import { required } from "@/shared/utils/required.utils";
import { withDatabaseSettings } from "./database-settings.utils";

type ServedCertificateSpec = Pick<NonNullable<AgentRuntimeSpec["certificate"]>, "path" | "reload">;

/**
 * The sealed bundle and the served certificate differ between Servers and over time, so the spec is kept without them
 * and the document fills them in per Server. A spec that serves no certificate has no `certificate` key, so older specs
 * keep their hashes.
 */
export type RuntimeSpec = Omit<AgentRuntimeSpec, "sealed" | "certificate"> & {
    certificate?: ServedCertificateSpec;
};

type RuntimeSpecApp = Pick<
    AppExtendedModel,
    | "appType"
    | "appPorts"
    | "entrypoint"
    | "startCommand"
    | "cpuLimit"
    | "cpuReservation"
    | "memoryLimit"
    | "memoryReservation"
    | "healthChechHttpGetPath"
    | "healthCheckHttpPort"
    | "healthCheckHttpScheme"
    | "healthCheckHttpHeadersJson"
    | "healthCheckTcpPort"
    | "healthCheckCommand"
    | "healthCheckPeriodSeconds"
    | "healthCheckTimeoutSeconds"
    | "healthCheckFailureThreshold"
    | "healthCheckStartPeriodSeconds"
    | "healthCheckStartIntervalSeconds"
    | "securityContextRunAsUser"
    | "securityContextRunAsGroup"
    | "stopSignal"
    | "stopGracePeriodSeconds"
> & { domains: { port: number }[] };

/** As Docker's default. */
const DEFAULT_GRACE_SECONDS = 30;

/** A database's: long enough to finish writing its buffers instead of recovering from its log at the next start. */
const DATABASE_GRACE_SECONDS = 60;

/**
 * So requests on their way still find it. The rollout drains before the signal, so the grace period is the App's own.
 */
const DRAIN_SECONDS = 5;

/** Railway's five minutes. */
const HTTP_START_SECONDS = 300;

/** Railway's five-minute health check window. */
const ROLLOUT_DEADLINE_SECONDS = 300;

/** So a version that crashes right after it starts never replaces the running one. */
const MIN_READY_SECONDS_WITHOUT_CHECK = 10;

const words = z.array(z.string());
const headersZodModel = z.array(z.strictObject({ name: z.string().min(1), value: z.string() }));

/** A Server runs an image only by digest. */
export const isImageByDigest = (image: string) => /^[^\s@]+@sha256:[a-f0-9]{64}$/.test(image);

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** The SHA-256 of a spec's JSON: identical specs, whichever Deployment made them, have one hash. */
export const runtimeSpecHash = (spec: RuntimeSpec) => sha256(JSON.stringify(spec));

/**
 * As Compose's entrypoint and command: the entrypoint runs in place of the image's, and the start command in place of
 * the image's command. An entrypoint alone runs without the image's command, and an empty start command replaces it
 * with none. `$(NAME)` stays as written for fastploy-init to expand from the Deployment's variables.
 */
function commandOf(app: RuntimeSpecApp): Pick<RuntimeSpec, "command" | "args"> {
    // "sleep infinity" is the program and its first argument; sh -c "a && b" keeps its script as one word.
    const entrypoint = commandWords(app.entrypoint ?? "");
    const args = app.startCommand == null ? null : commandWords(app.startCommand);
    return entrypoint.length ? { command: entrypoint, args } : { command: null, args: withDatabaseSettings(app, args) };
}

function hostnamePort(app: RuntimeSpecApp) {
    if (app.appType !== "APP" || app.domains.length === 0) return undefined;
    return Math.min(...app.domains.map(({ port }) => port));
}

type Timing = Pick<AgentProbe, "periodSeconds" | "timeoutSeconds" | "failureThreshold">;
type Handler = Pick<AgentProbe, "http" | "tcp" | "command">;

const probe = (handler: Partial<Handler>, timing: Timing): AgentProbe => ({
    http: null,
    tcp: null,
    command: null,
    ...handler,
    initialDelaySeconds: 0,
    successThreshold: 1,
    ...timing,
});

/**
 * Over TCP on the loopback address: PostgreSQL, MySQL and MariaDB initialize a new data directory with a server on its
 * socket alone, so the first start counts as ready only once the real server runs.
 */
const DATABASE_READINESS: Record<string, string> = {
    POSTGRES: 'pg_isready -q -h 127.0.0.1 -p 5432 -U "$POSTGRES_USER" -d "$POSTGRES_DB"',
    MYSQL: "mysqladmin ping -h 127.0.0.1 --silent",
    // MariaDB logs each refused sign-in, and counts as up however this one ends.
    MARIADB: 'MYSQL_PWD="$MYSQL_PASSWORD" mariadb-admin ping -h 127.0.0.1 -u "$MYSQL_USER" --silent',
    MONGODB: 'mongosh --quiet --norc --host 127.0.0.1 --eval "quit(db.adminCommand({ ping: 1 }).ok ? 0 : 1)"',
    CLICKHOUSE: "wget -q -O /dev/null http://127.0.0.1:8123/ping",
    REDIS: 'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli -h 127.0.0.1 ping | grep -q PONG',
};

/** Neither gets a startup check: nothing restarts a slow App on a guess. */
function defaultReadiness(app: RuntimeSpecApp): AgentProbe | null {
    const command = DATABASE_READINESS[app.appType];
    if (command)
        return probe({ command: ["sh", "-c", command] }, { periodSeconds: 5, timeoutSeconds: 5, failureThreshold: 6 });
    const port = hostnamePort(app);
    return port === undefined
        ? null
        : probe({ tcp: { port } }, { periodSeconds: 2, timeoutSeconds: 1, failureThreshold: 3 });
}

function configuredHandler(app: RuntimeSpecApp): Handler {
    if (app.healthChechHttpGetPath) {
        const headers = app.healthCheckHttpHeadersJson
            ? headersZodModel.parse(JSON.parse(app.healthCheckHttpHeadersJson))
            : [];
        return {
            http: {
                port: app.healthCheckHttpPort ?? 80,
                path: app.healthChechHttpGetPath,
                https: app.healthCheckHttpScheme === "HTTPS",
                headers,
            },
            tcp: null,
            command: null,
        };
    }
    if (app.healthCheckCommand) {
        const command = words.min(1).parse(JSON.parse(app.healthCheckCommand));
        return { http: null, tcp: null, command };
    }
    return { http: null, tcp: { port: required(app.healthCheckTcpPort) }, command: null };
}

/**
 * While starting, a check gets at most its interval to answer, so the allowance holds whether checks fail fast or hang.
 */
function startupTiming(app: RuntimeSpecApp): Timing {
    const startPeriod = app.healthCheckStartPeriodSeconds;
    const command = !!app.healthCheckCommand;
    const interval = command ? app.healthCheckPeriodSeconds : 10;
    const periodSeconds = startPeriod > 0 ? app.healthCheckStartIntervalSeconds : interval;
    const afterStart = command ? interval * app.healthCheckFailureThreshold : HTTP_START_SECONDS;
    return {
        periodSeconds,
        timeoutSeconds: Math.min(command ? app.healthCheckTimeoutSeconds : 3, periodSeconds),
        failureThreshold: Math.ceil((startPeriod + afterStart) / periodSeconds),
    };
}

/**
 * It never restarts a running Replica: a health endpoint failing on a slow database would otherwise restart every
 * Replica at once, turning a slowdown into an outage.
 */
export function runtimeChecks(app: RuntimeSpecApp): Pick<RuntimeSpec, "startup" | "readiness"> {
    const configured = [app.healthChechHttpGetPath, app.healthCheckTcpPort, app.healthCheckCommand].filter(Boolean);
    if (configured.length === 0) return { startup: null, readiness: defaultReadiness(app) };
    if (configured.length > 1)
        throw new ServiceException(
            "Multiple Health Checks are configured. Please configure only one type of Health Check.",
        );
    const handler = configuredHandler(app);
    return {
        startup: probe(handler, startupTiming(app)),
        readiness: probe(handler, {
            periodSeconds: app.healthCheckPeriodSeconds,
            timeoutSeconds: app.healthCheckTimeoutSeconds,
            failureThreshold: app.healthCheckFailureThreshold,
        }),
    };
}

/** CPU in millicores; memory in decimal megabytes, as the App's settings count it. */
function resourcesOf(app: RuntimeSpecApp): RuntimeSpec["resources"] {
    return {
        cpuLimitMillis: app.cpuLimit || null,
        cpuReservationMillis: app.cpuReservation || null,
        memoryLimitBytes: app.memoryLimit ? app.memoryLimit * 1_000_000 : null,
        pidsLimit: null,
    };
}

function userOf(app: RuntimeSpecApp): RuntimeSpec["user"] {
    const { securityContextRunAsUser: uid, securityContextRunAsGroup: gid } = app;
    if (uid == null && gid == null) return null;
    return { uid: uid ?? 0, gid: gid ?? 0 };
}

/** The grace period is the time between the stop signal and the kill. */
export function appRuntimeSpec(app: RuntimeSpecApp, image: string, volumes: RuntimeSpec["volumes"] = []): RuntimeSpec {
    if (!isImageByDigest(image))
        throw new ServiceException(`${image} is not pinned to a digest, so a Server cannot run it.`);
    return {
        image: canonicalImage(image),
        ...commandOf(app),
        workingDir: null,
        user: userOf(app),
        resources: resourcesOf(app),
        stopSignal: app.stopSignal ? stopSignalZodModel.parse(app.stopSignal) : null,
        gracePeriodSeconds:
            app.stopGracePeriodSeconds ?? (app.appType === "APP" ? DEFAULT_GRACE_SECONDS : DATABASE_GRACE_SECONDS),
        preStop: null,
        ...runtimeChecks(app),
        volumes,
        imageMounts: null,
    };
}

type RolloutTiming = {
    strategy: "ROLLING" | "RECREATE";
    drainSeconds: number;
    minReadySeconds: number;
    progressDeadlineSeconds: number;
};

/** Plus the old Replica's whole grace period when Recreate waits for it to stop first. */
/** How long the startup check lets the App start before it stops the container. */
export const startupSeconds = (startup: RuntimeSpec["startup"]) =>
    startup ? startup.initialDelaySeconds + startup.periodSeconds * startup.failureThreshold : 0;

/** The Start period an HTTP or TCP startup check was given, which `startupTiming` puts before its five minutes. */
export const startPeriodSeconds = (startup: RuntimeSpec["startup"]) =>
    startup && !startup.command ? Math.max(0, startupSeconds(startup) - HTTP_START_SECONDS) : 0;

export function rolloutTiming(app: RuntimeSpecApp & Pick<AppExtendedModel, "appVolumes">, spec: RuntimeSpec) {
    const rolling = rollsWithoutDowntime(app.appVolumes);
    const stopping = rolling ? 0 : spec.gracePeriodSeconds;
    const starting = Math.max(ROLLOUT_DEADLINE_SECONDS, startupSeconds(spec.startup) + 60);
    return {
        strategy: rolling ? "ROLLING" : "RECREATE",
        drainSeconds: rolling ? DRAIN_SECONDS : 0,
        minReadySeconds: spec.readiness ? 0 : MIN_READY_SECONDS_WITHOUT_CHECK,
        progressDeadlineSeconds: starting + stopping,
    } satisfies RolloutTiming;
}
