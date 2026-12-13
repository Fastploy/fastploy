import { createTestApp } from "@/__tests__/app-test.utils";
import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import type { AppTemplateModel } from "@/shared/model/app-template.model";
import { clickhouseAppTemplate } from "@/shared/templates/databases/clickhouse.template";
import { mariadbAppTemplate } from "@/shared/templates/databases/mariadb.template";
import { mongodbAppTemplate } from "@/shared/templates/databases/mongodb.template";
import { mysqlAppTemplate } from "@/shared/templates/databases/mysql.template";
import { postgreAppTemplate } from "@/shared/templates/databases/postgres.template";
import { redisAppTemplate } from "@/shared/templates/databases/redis.template";
import {
    appRuntimeSpec,
    isImageByDigest,
    rolloutTiming,
    runtimeChecks,
    runtimeSpecHash,
    startPeriodSeconds,
} from "./runtime-spec.utils";

const IMAGE = `ghcr.io/acme/web:1@sha256:${"a".repeat(64)}`;

function fromTemplate(template: AppTemplateModel, overrides: Partial<AppExecutionModel> = {}) {
    const [content] = template.templates;
    return createTestApp({
        ...(content?.appModel as Partial<AppExecutionModel>),
        appPorts: content?.appPorts ?? [],
        appVolumes: (content?.appVolumes ?? []).map((volume) => ({ ...volume, sharedAccess: false })),
        domains: [],
        ...overrides,
    } as Partial<AppExecutionModel>);
}

const tcp = (port: number, periodSeconds: number, timeoutSeconds: number, failureThreshold: number) => ({
    http: null,
    tcp: { port },
    command: null,
    initialDelaySeconds: 0,
    periodSeconds,
    timeoutSeconds,
    failureThreshold,
    successThreshold: 1,
});

describe("the image a Server pulls", () => {
    // containerd pulls only full names: the Templates' Docker Hub images (`mysql:9.7.4`) never pulled as they were.
    it.each([
        ["mysql:9.7.4", "docker.io/library/mysql:9.7.4"],
        ["clickhouse/clickhouse-server:26.8", "docker.io/clickhouse/clickhouse-server:26.8"],
        ["docker.io/library/redis:8-alpine", "docker.io/library/redis:8-alpine"],
        ["ghcr.io/acme/web:1", "ghcr.io/acme/web:1"],
        ["registry.fastploy.internal/app-web", "registry.fastploy.internal/app-web"],
        ["localhost:5000/web", "localhost:5000/web"],
    ])("%s goes as %s", (name, full) => {
        const digest = `@sha256:${"b".repeat(64)}`;
        expect(appRuntimeSpec(createTestApp(), `${name}${digest}`).image).toBe(`${full}${digest}`);
    });
});

describe("the runtime spec of every App type", () => {
    it.each([
        ["PostgreSQL", postgreAppTemplate, "pg_isready -q -h 127.0.0.1"],
        ["MySQL", mysqlAppTemplate, "mysqladmin ping -h 127.0.0.1"],
        ["MariaDB", mariadbAppTemplate, "mariadb-admin ping -h 127.0.0.1"],
        ["MongoDB", mongodbAppTemplate, "mongosh --quiet --norc --host 127.0.0.1"],
        ["ClickHouse", clickhouseAppTemplate, "http://127.0.0.1:8123/ping"],
        ["Redis", redisAppTemplate, "redis-cli -h 127.0.0.1 ping"],
    ])("%s is checked by its engine's command and stops with a database's grace", (_name, template, command) => {
        const spec = appRuntimeSpec(fromTemplate(template), IMAGE);
        expect(spec).toMatchObject({
            image: IMAGE,
            stopSignal: null,
            gracePeriodSeconds: 60,
            startup: null,
            readiness: { http: null, tcp: null, periodSeconds: 5, timeoutSeconds: 5, failureThreshold: 6 },
        });
        expect(spec.readiness?.command?.slice(0, 2)).toEqual(["sh", "-c"]);
        expect(spec.readiness?.command?.[2]).toContain(command);
    });

    it.each([
        ["a worker, without a Hostname", [], null],
        ["an App, on its lowest Hostname port", [{ port: 8080 }, { port: 3000 }], tcp(3000, 2, 1, 3)],
    ])("an App without a Health Check: %s", (_name, domains, readiness) => {
        const spec = appRuntimeSpec(createTestApp({ domains } as Partial<AppExecutionModel>), IMAGE);
        expect(spec).toMatchObject({ startup: null, readiness, stopSignal: null, gracePeriodSeconds: 30 });
    });

    it("keeps $(NAME) in the commands of the Redis and PostgreSQL templates for fastploy-init", () => {
        expect(appRuntimeSpec(fromTemplate(redisAppTemplate), IMAGE)).toMatchObject({
            command: ["redis-server"],
            args: ["--requirepass", "$(REDIS_PASSWORD)", "--appendonly", "yes"],
        });
        const postgres = appRuntimeSpec(fromTemplate(postgreAppTemplate), IMAGE);
        expect(postgres.command).toBeNull();
        expect(postgres.args).toContain("hba_file=/etc/fastploy/pg_hba.conf");
        expect(postgres.user).toEqual({ uid: 70, gid: 70 });
    });
});

describe("an App's runtime spec", () => {
    it("names the image only by its digest", () => {
        expect(isImageByDigest(IMAGE)).toBe(true);
        expect(() => appRuntimeSpec(createTestApp(), "ghcr.io/acme/web:1")).toThrow("is not pinned to a digest");
    });

    it("keeps limits in millicores and decimal megabytes, and the reservation as the CPU weight", () => {
        const app = createTestApp({ cpuLimit: 750, memoryLimit: 512, cpuReservation: 250, memoryReservation: 128 });
        expect(appRuntimeSpec(app, IMAGE).resources).toEqual({
            cpuLimitMillis: 750,
            cpuReservationMillis: 250,
            memoryLimitBytes: 512_000_000,
            pidsLimit: null,
        });
        expect(appRuntimeSpec(createTestApp(), IMAGE).resources).toEqual({
            cpuLimitMillis: null,
            cpuReservationMillis: null,
            memoryLimitBytes: null,
            pidsLimit: null,
        });
    });

    it("sends Compose's stop_signal itself and counts the grace period from it", () => {
        const spec = appRuntimeSpec(createTestApp({ stopSignal: "SIGQUIT", stopGracePeriodSeconds: 45 }), IMAGE);
        expect(spec).toMatchObject({ stopSignal: "SIGQUIT", gracePeriodSeconds: 45 });
    });

    it.each([
        [{ containerCommand: "sleep infinity" }, { command: ["sleep", "infinity"], args: null }],
        [{ containerCommand: 'sh -c "a && b"' }, { command: ["sh", "-c", "a && b"], args: null }],
        [
            { containerEntrypointJson: '["/entry"]', containerArgs: '["serve"]' },
            { command: ["/entry"], args: ["serve"] },
        ],
        [
            { containerEntrypointJson: "[]", containerArgs: '["/app", "run"]' },
            { command: ["/app", "run"], args: [] },
        ],
        [{}, { command: null, args: null }],
    ])("runs the command and arguments as the App names them: %j", (settings, expected) => {
        expect(appRuntimeSpec(createTestApp(settings), IMAGE)).toMatchObject(expected);
    });

    it("refuses a cleared entrypoint without a command", () => {
        expect(() => appRuntimeSpec(createTestApp({ containerEntrypointJson: "[]" }), IMAGE)).toThrow(
            "requires a nonempty container command",
        );
    });

    it("runs as the App's user and group, root's for the one it does not name", () => {
        expect(appRuntimeSpec(createTestApp({ securityContextRunAsUser: 1000 }), IMAGE).user).toEqual({
            uid: 1000,
            gid: 0,
        });
        expect(appRuntimeSpec(createTestApp(), IMAGE).user).toBeNull();
    });

    it("hashes identical specs alike, whichever App made them", () => {
        const one = appRuntimeSpec(createTestApp({ id: "one" }), IMAGE);
        const other = appRuntimeSpec(createTestApp({ id: "other", name: "Other" }), IMAGE);
        expect(runtimeSpecHash(one)).toMatch(/^[a-f0-9]{64}$/);
        expect(runtimeSpecHash(one)).toBe(runtimeSpecHash(other));
        expect(runtimeSpecHash(appRuntimeSpec(createTestApp({ cpuLimit: 100 }), IMAGE))).not.toBe(runtimeSpecHash(one));
    });
});

describe("a Health Check", () => {
    it("keeps HTTP's port, path, scheme and headers, and a five-minute startup allowance", () => {
        const checks = runtimeChecks(
            createTestApp({
                healthChechHttpGetPath: "/health",
                healthCheckHttpPort: 8080,
                healthCheckHttpScheme: "HTTPS",
                healthCheckHttpHeadersJson: '[{"name":"X-Health","value":"yes"}]',
                healthCheckPeriodSeconds: 12,
                healthCheckTimeoutSeconds: 4,
                healthCheckFailureThreshold: 6,
            }),
        );
        const http = { port: 8080, path: "/health", https: true, headers: [{ name: "X-Health", value: "yes" }] };
        expect(checks.readiness).toEqual({
            http,
            tcp: null,
            command: null,
            initialDelaySeconds: 0,
            periodSeconds: 12,
            timeoutSeconds: 4,
            failureThreshold: 6,
            successThreshold: 1,
        });
        expect(checks.startup).toMatchObject({ http, periodSeconds: 10, timeoutSeconds: 3, failureThreshold: 30 });
    });

    it("checks a command every start interval during the start period, then retries times its interval", () => {
        const checks = runtimeChecks(
            createTestApp({
                healthCheckCommand: '["/bin/sh","-c","test -f /ready"]',
                healthCheckStartPeriodSeconds: 25,
                healthCheckPeriodSeconds: 7,
                healthCheckTimeoutSeconds: 2,
                healthCheckFailureThreshold: 4,
            }),
        );
        expect(checks.readiness).toMatchObject({
            command: ["/bin/sh", "-c", "test -f /ready"],
            periodSeconds: 7,
            timeoutSeconds: 2,
            failureThreshold: 4,
        });
        // Every 5 seconds for the 25 second start period and the 4 checks 7 seconds apart after it: 53 seconds.
        expect(checks.startup).toMatchObject({ periodSeconds: 5, timeoutSeconds: 2, failureThreshold: 11 });
    });

    it.each([
        [
            { healthCheckStartPeriodSeconds: 60, healthCheckFailureThreshold: 3 },
            { periodSeconds: 5, failureThreshold: 30 },
        ],
        [
            { healthCheckStartPeriodSeconds: 10, healthCheckStartIntervalSeconds: 2, healthCheckFailureThreshold: 3 },
            { periodSeconds: 2, failureThreshold: 50 },
        ],
        [
            { healthCheckTimeoutSeconds: 30, healthCheckStartPeriodSeconds: 60 },
            { periodSeconds: 5, timeoutSeconds: 5 },
        ],
        [{ healthCheckFailureThreshold: 3 }, { periodSeconds: 30, failureThreshold: 3 }],
    ])("shapes the startup check of pg_isready from %j", (settings, expected) => {
        const app = createTestApp({
            healthCheckCommand: '["pg_isready"]',
            healthCheckPeriodSeconds: 30,
            healthCheckTimeoutSeconds: 5,
            ...settings,
        });
        expect(runtimeChecks(app).startup).toMatchObject({ initialDelaySeconds: 0, ...expected });
    });

    it("gives an HTTP check five minutes after its start period", () => {
        const { startup } = runtimeChecks(
            createTestApp({ healthChechHttpGetPath: "/health", healthCheckStartPeriodSeconds: 120 }),
        );
        expect(startup).toMatchObject({ periodSeconds: 5, failureThreshold: 84, timeoutSeconds: 3 });
    });

    it("tells the rollout the Start period of an HTTP or TCP check back, and none for a command or no check", () => {
        const http = (start: number) =>
            runtimeChecks(createTestApp({ healthChechHttpGetPath: "/health", healthCheckStartPeriodSeconds: start }));
        expect(startPeriodSeconds(http(120).startup)).toBe(120);
        expect(startPeriodSeconds(http(0).startup)).toBe(0);
        const tcp = runtimeChecks(createTestApp({ healthCheckTcpPort: 3000, healthCheckStartPeriodSeconds: 30 }));
        expect(startPeriodSeconds(tcp.startup)).toBe(30);
        const command = runtimeChecks(
            createTestApp({ healthCheckCommand: JSON.stringify(["true"]), healthCheckStartPeriodSeconds: 60 }),
        );
        expect(startPeriodSeconds(command.startup)).toBe(0);
        expect(startPeriodSeconds(null)).toBe(0);
    });

    it("refuses more than one kind", () => {
        expect(() => runtimeChecks(createTestApp({ healthChechHttpGetPath: "/", healthCheckTcpPort: 80 }))).toThrow(
            "configure only one type",
        );
    });
});

describe("the rollout's timing", () => {
    it("rolls an App without an unshared Volume, draining 5 seconds, within five minutes", () => {
        const app = createTestApp({ domains: [{ port: 3000 }] } as Partial<AppExecutionModel>);
        expect(rolloutTiming(app, appRuntimeSpec(app, IMAGE))).toEqual({
            strategy: "ROLLING",
            drainSeconds: 5,
            minReadySeconds: 0,
            progressDeadlineSeconds: 300,
        });
    });

    it("recreates a database, waiting for its grace period, and makes a worker without a check run 10 seconds", () => {
        const redis = fromTemplate(redisAppTemplate, { stopGracePeriodSeconds: 60 });
        expect(rolloutTiming(redis, appRuntimeSpec(redis, IMAGE))).toMatchObject({
            strategy: "RECREATE",
            drainSeconds: 0,
            progressDeadlineSeconds: 360,
        });
        const worker = createTestApp();
        expect(rolloutTiming(worker, appRuntimeSpec(worker, IMAGE)).minReadySeconds).toBe(10);
    });

    it("waits as long as a long startup check allows", () => {
        const app = createTestApp({ healthChechHttpGetPath: "/health", healthCheckStartPeriodSeconds: 600 });
        // 5 s checks for 600 + 300 seconds, and a minute more.
        expect(rolloutTiming(app, appRuntimeSpec(app, IMAGE)).progressDeadlineSeconds).toBe(960);
    });
});
