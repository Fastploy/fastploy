import { AppTemplateUtils, databaseAccounts, throwawayDatabaseVariables } from "@/server/apps/app-template.utils";
import { EnvVarUtils } from "@/server/utils/env-var.utils";
import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import type {
    AppTemplateContentModel,
    AppTemplateInputSettingsModel,
    AppTemplateModel,
} from "@/shared/model/app-template.model";
import type { DatabaseTemplateInfoModel } from "@/shared/model/database-template-info.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { ResourceNameUtils } from "@/shared/utils/resource-name.utils";

vi.mock("node:crypto", () => ({
    default: {
        randomBytes: vi.fn(() => ({
            toString: vi.fn(() => "mockedRandomValue"),
        })),
    },
}));

describe("AppTemplateService", () => {
    describe("populateRandomValues", () => {
        it("should populate random values for inputs with randomGeneratedIfEmpty set to true and value is empty", () => {
            const inputValues: AppTemplateInputSettingsModel[] = [
                { key: "key1", value: "", randomGeneratedIfEmpty: true, isEnvVar: false, label: "" },
                { key: "key2", value: "existingValue", randomGeneratedIfEmpty: true, isEnvVar: false, label: "" },
                { key: "key3", value: "", randomGeneratedIfEmpty: false, isEnvVar: false, label: "" },
            ];

            AppTemplateUtils.populateRandomValues(inputValues);

            expect(inputValues[0].value).toBe("mockedRandomValue");
            expect(inputValues[1].value).toBe("existingValue");
            expect(inputValues[2].value).toBe("");
        });

        it("should not change values for inputs with randomGeneratedIfEmpty set to false", () => {
            const inputValues: AppTemplateInputSettingsModel[] = [
                { key: "key1", value: "", randomGeneratedIfEmpty: false, isEnvVar: false, label: "" },
            ];

            AppTemplateUtils.populateRandomValues(inputValues);

            expect(inputValues[0].value).toBe("");
        });

        it("should not change values for inputs with randomGeneratedIfEmpty set to true but value is not empty", () => {
            const inputValues: AppTemplateInputSettingsModel[] = [
                { key: "key1", value: "existingValue", randomGeneratedIfEmpty: true, isEnvVar: false, label: "" },
            ];

            AppTemplateUtils.populateRandomValues(inputValues);

            expect(inputValues[0].value).toBe("existingValue");
        });

        describe("mapTemplateInputValuesToApp", () => {
            it("should map template input values to app model", () => {
                const appTemplate: AppTemplateContentModel = {
                    appModel: {
                        name: "Test",
                        appType: "APP",
                        sourceType: "GIT",
                        variables: { FROM_TEMPLATE: "kept" },
                        replicas: 1,
                        inboundTraffic: "ALLOW_ALL",
                        outboundTraffic: "ALLOW_ALL",
                        healthCheckPeriodSeconds: 15,
                        healthCheckTimeoutSeconds: 5,
                        healthCheckFailureThreshold: 3,
                    },
                    inputSettings: [],
                    appVolumes: [],
                    appFileMounts: [],
                    appPorts: [],
                };
                const inputValues: AppTemplateInputSettingsModel[] = [
                    { key: "ENV_VAR1", value: "value1", randomGeneratedIfEmpty: false, isEnvVar: true, label: "" },
                    {
                        key: "replicas",
                        value: 3,
                        randomGeneratedIfEmpty: false,
                        isEnvVar: false,
                        label: "",
                    },
                ];

                const app = AppTemplateUtils.mapTemplateInputValuesToApp(appTemplate, inputValues);

                expect(app.variables).toEqual({ FROM_TEMPLATE: "kept", ENV_VAR1: "value1" });
                expect(app.replicas).toBe(3);
            });
        });

        describe("replacePlaceholdersInEnvVariablesWithDatabaseInfo", () => {
            it("should replace placeholders in env variables with database info", () => {
                const app: AppExecutionModel = {
                    variables: { DB_NAME: "{databaseName} {username} {password} {port} {hostname}", KEEP: "{other}" },
                    appType: "MYSQL",
                    appPorts: [
                        {
                            id: "port-1",
                            appId: "database-app",
                            port: 3306,
                            protocol: "TCP",
                            createdAt: new Date(0),
                            updatedAt: new Date(0),
                        },
                    ],
                    id: "app-id",
                } as unknown as AppExecutionModel;
                const databaseInfo: DatabaseTemplateInfoModel = {
                    databaseName: "testDB",
                    username: "testUser",
                    password: "testPass",
                    port: 3306,
                    hostname: "localhost",
                    internalConnectionUrl: "mongodb://localhost:3306/testDB",
                };

                AppTemplateUtils.replacePlaceholdersInEnvVariablesWithDatabaseInfo(app, databaseInfo);

                expect(app.variables).toEqual({ DB_NAME: "testDB testUser testPass 3306 localhost", KEEP: "{other}" });
            });
        });

        describe("getDatabaseModelFromApp", () => {
            it("should return database model for MONGODB app type", () => {
                const app = {
                    appType: "MONGODB",
                    variables: {
                        MONGO_INITDB_DATABASE: "testDB",
                        MONGO_INITDB_ROOT_USERNAME: "testUser",
                        MONGO_INITDB_ROOT_PASSWORD: "testPass",
                    },
                    appPorts: [{ port: 27017 }],
                    id: "app-id",
                } as unknown as AppExecutionModel;

                const databaseModel = AppTemplateUtils.getDatabaseModelFromApp(app);

                expect(databaseModel.databaseName).toBe("testDB");
                expect(databaseModel.username).toBe("testUser");
                expect(databaseModel.password).toBe("testPass");
                expect(databaseModel.port).toBe(27017);
                expect(databaseModel.hostname).toBe(ResourceNameUtils.toPrivateDomain("app-id"));
            });

            it.each([
                ["MYSQL", "mysql"],
                ["MARIADB", "mariadb"],
            ] as const)("keeps the %s connection protocol", (appType, protocol) => {
                const app = createTestApp({
                    id: "database-app",
                    name: "Database",
                    appType,
                    variables: { MYSQL_DATABASE: "testDB", MYSQL_USER: "testUser", MYSQL_PASSWORD: "testPass" },
                    appPorts: [
                        {
                            id: "port-1",
                            appId: "database-app",
                            port: 3306,
                            protocol: "TCP",
                            createdAt: new Date(0),
                            updatedAt: new Date(0),
                        },
                    ],
                });
                const model = AppTemplateUtils.getDatabaseModelFromApp(app);
                expect(model.internalConnectionUrl).toBe(
                    `${protocol}://testUser:testPass@${ResourceNameUtils.toPrivateDomain(app.id)}:3306/testDB`,
                );
            });

            it("keeps PostgreSQL credentials", () => {
                const app = createTestApp({
                    id: "database-app",
                    name: "Database",
                    appType: "POSTGRES",
                    variables: { POSTGRES_DB: "first", POSTGRES_USER: "owner", POSTGRES_PASSWORD: "secret" },
                    appPorts: [
                        {
                            id: "port-1",
                            appId: "database-app",
                            port: 5432,
                            protocol: "TCP",
                            createdAt: new Date(0),
                            updatedAt: new Date(0),
                        },
                    ],
                });
                expect(AppTemplateUtils.getDatabaseModelFromApp(app)).toMatchObject({
                    databaseName: "first",
                    username: "owner",
                    password: "secret",
                    internalConnectionUrl: `postgresql://owner:secret@${ResourceNameUtils.toPrivateDomain(app.id)}:5432/first`,
                });
            });

            it.each([
                [null, "", ""],
                ["redis-server --appendonly yes", "", ""],
                ["redis-server --requirepass secret", "secret", "default:secret@"],
            ])("reads Redis password from the start command %s", (startCommand, password, credentials) => {
                const app = createTestApp({
                    id: "redis-app",
                    name: "Redis",
                    appType: "REDIS",
                    startCommand,
                    appPorts: [
                        {
                            id: "port-1",
                            appId: "redis-app",
                            port: 6379,
                            protocol: "TCP",
                            createdAt: new Date(0),
                            updatedAt: new Date(0),
                        },
                    ],
                });
                expect(AppTemplateUtils.getDatabaseModelFromApp(app)).toEqual({
                    databaseName: "",
                    username: "",
                    password,
                    port: 6379,
                    hostname: ResourceNameUtils.toPrivateDomain(app.id),
                    internalConnectionUrl: `redis://${credentials}${ResourceNameUtils.toPrivateDomain(app.id)}:6379`,
                });
            });

            it.each([
                [{ REDIS_PASSWORD: "p@ss $(x)" }, "p@ss $(x)"],
                [{}, ""],
            ])("reads a Redis password the arguments reference from its variable %j", (variables, password) => {
                const app = createTestApp({
                    id: "redis-app",
                    appType: "REDIS",
                    startCommand: "redis-server --requirepass $(REDIS_PASSWORD)",
                    variables,
                    appPorts: [{ id: "port-1", appId: "redis-app", port: 6379, protocol: "TCP" }] as never,
                });
                expect(AppTemplateUtils.getDatabaseModelFromApp(app).password).toBe(password);
            });

            it("encodes a Redis password in the URL and connects through the given hostname", () => {
                const app = createTestApp({
                    id: "redis-app",
                    appType: "REDIS",
                    startCommand: "redis-server --requirepass a%b/c@d",
                    appPorts: [{ id: "port-1", appId: "redis-app", port: 6379, protocol: "TCP" }] as never,
                });
                expect(AppTemplateUtils.getDatabaseModelFromApp(app, "cache")).toMatchObject({
                    hostname: "cache",
                    password: "a%b/c@d",
                    internalConnectionUrl: "redis://default:a%25b%2Fc%40d@cache:6379",
                });
            });

            it("rejects a Redis password flag without its value", () => {
                const app = createTestApp({
                    id: "redis-app",
                    name: "Redis",
                    appType: "REDIS",
                    startCommand: "redis-server --requirepass",
                    appPorts: [
                        {
                            id: "port-1",
                            appId: "redis-app",
                            port: 6379,
                            protocol: "TCP",
                            createdAt: new Date(0),
                            updatedAt: new Date(0),
                        },
                    ],
                });
                expect(() => AppTemplateUtils.getDatabaseModelFromApp(app)).toThrow("Error parsing database info");
            });

            it("should throw ServiceException for unknown app type", () => {
                const app = createTestApp({ id: "app-id", name: "Unknown App", appType: "UNKNOWN" });

                expect(() => AppTemplateUtils.getDatabaseModelFromApp(app)).toThrow(ServiceException);
            });
        });
    });
});

import { createTestApp } from "@/__tests__/app-test.utils";

function databaseApp(appType: string, envVars: string, ports: number[] = [5432]) {
    return createTestApp({
        appType,
        variables: EnvVarUtils.parse(envVars),
        appPorts: ports.map((port) => ({
            id: `port-${port}`,
            appId: "demo-app",
            port,
            protocol: "TCP",
            createdAt: new Date(0),
            updatedAt: new Date(0),
        })),
    });
}

it.each([
    ["POSTGRES_PASSWORD=secret", "postgres"],
    ["POSTGRES_PASSWORD=secret\nPOSTGRES_USER=owner", "owner"],
])("applies official PostgreSQL user/database defaults", (envVars, username) => {
    expect(AppTemplateUtils.getDatabaseModelFromApp(databaseApp("POSTGRES", envVars))).toMatchObject({
        username,
        databaseName: username,
        password: "secret",
    });
});

it("uses MariaDB environment names before MySQL aliases, with per-field fallback", () => {
    const app = databaseApp(
        "MARIADB",
        "MARIADB_DATABASE=maria\nMYSQL_DATABASE=mysql\nMARIADB_USER=owner\nMYSQL_USER=ignored\nMYSQL_PASSWORD=secret",
        [3306],
    );
    expect(AppTemplateUtils.getDatabaseModelFromApp(app)).toMatchObject({
        databaseName: "maria",
        username: "owner",
        password: "secret",
    });
});

it("uses a known root password when no MySQL application user is configured", () => {
    const app = databaseApp("MYSQL", "MYSQL_DATABASE=data\nMYSQL_ROOT_PASSWORD=secret", [3306]);
    expect(AppTemplateUtils.getDatabaseModelFromApp(app)).toMatchObject({
        databaseName: "data",
        username: "root",
        password: "secret",
    });
});

it("defaults MongoDB target to test while authenticating the root user against admin", () => {
    const app = databaseApp("MONGODB", "MONGO_INITDB_ROOT_USERNAME=owner\nMONGO_INITDB_ROOT_PASSWORD=p@ss", [27017]);
    expect(AppTemplateUtils.getDatabaseModelFromApp(app)).toMatchObject({
        databaseName: "test",
        username: "owner",
        password: "p@ss",
        internalConnectionUrl: "mongodb://owner:p%40ss@svc-demo-app:27017/test?authSource=admin",
    });
});

it("connects to ClickHouse over HTTP, even when its native port comes first", () => {
    const app = databaseApp(
        "CLICKHOUSE",
        "CLICKHOUSE_DB=events\nCLICKHOUSE_USER=owner\nCLICKHOUSE_PASSWORD=p@ss\nCLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1",
        [9000, 8123],
    );
    expect(AppTemplateUtils.getDatabaseModelFromApp(app)).toMatchObject({
        databaseName: "events",
        username: "owner",
        password: "p@ss",
        port: 8123,
        internalConnectionUrl: "http://owner:p%40ss@svc-demo-app:8123/events",
    });
    const unnamed = databaseApp("CLICKHOUSE", "CLICKHOUSE_PASSWORD=secret", [8123]);
    expect(AppTemplateUtils.getDatabaseModelFromApp(unnamed)).toMatchObject({
        databaseName: "default",
        username: "default",
    });
});

it("chooses the standard database TCP port even when auxiliary and UDP ports come first", () => {
    const app = databaseApp("MYSQL", "MYSQL_DATABASE=data\nMYSQL_USER=owner\nMYSQL_PASSWORD=secret", [33060, 3306]);
    app.appPorts.unshift({ ...app.appPorts[0], id: "udp", protocol: "UDP", port: 3306 });
    expect(AppTemplateUtils.getDatabaseModelFromApp(app).port).toBe(3306);
});

it.each([
    ["POSTGRES_PASSWORD_FILE=/run/secrets/password", "POSTGRES_PASSWORD_FILE"],
    ["POSTGRES_USER_FILE=/run/secrets/user\nPOSTGRES_PASSWORD=secret", "POSTGRES_USER_FILE"],
    ["POSTGRES_HOST_AUTH_METHOD=trust", "POSTGRES_PASSWORD"],
])("reports missing or file-backed credentials without inventing values", (envVars, message) => {
    expect(() => AppTemplateUtils.getDatabaseModelFromApp(databaseApp("POSTGRES", envVars))).toThrow(message);
});

it("rejects ambiguous custom ports and UDP-only database ports", () => {
    expect(() =>
        AppTemplateUtils.getDatabaseModelFromApp(databaseApp("POSTGRES", "POSTGRES_PASSWORD=secret", [8080, 9090])),
    ).toThrow("TCP port");
    const app = databaseApp("POSTGRES", "POSTGRES_PASSWORD=secret");
    app.appPorts[0].protocol = "UDP";
    expect(() => AppTemplateUtils.getDatabaseModelFromApp(app)).toThrow("TCP port");
});

describe("a PostgreSQL database from its template", () => {
    const base = (major: number) => `ghcr.io/fastploy/postgres:${major}.0@sha256:${String(major).repeat(32)}`;
    beforeEach(() =>
        vi.stubEnv(
            "FP_POSTGRES_IMAGES",
            `18=ghcr.io/fastploy/postgres@sha256:${"18".repeat(32)},19=ghcr.io/fastploy/postgres@sha256:${"19".repeat(32)}`,
        ),
    );
    afterEach(() => vi.unstubAllEnvs());

    it("runs the release's base of the major chosen, tagged with its patch release", async () => {
        const { getPostgresAppTemplate } = await import("@/shared/templates/databases/postgres.template");
        const { postgresVersion } = await import("@/shared/postgres/postgres-catalog");
        const template = getPostgresAppTemplate();
        const major = template.inputSettings.find(({ key }) => key === "postgresMajor");
        expect(major?.value).toBe(18);
        const app = AppTemplateUtils.mapTemplateInputValuesToApp(template, template.inputSettings);
        expect(app).toMatchObject({
            postgresMajor: 18,
            containerImageSource: base(18).replace("18.0", postgresVersion(18)),
        });
        if (major) major.value = 19;
        expect(AppTemplateUtils.mapTemplateInputValuesToApp(template, template.inputSettings)).toMatchObject({
            postgresMajor: 19,
            containerImageSource: base(19).replace("19.0", postgresVersion(19)),
        });
    });

    it("keeps a server caller's own image, without the catalog's major, and refuses a major Fastploy does not run", async () => {
        const { getPostgresAppTemplate } = await import("@/shared/templates/databases/postgres.template");
        const template = getPostgresAppTemplate();
        template.inputSettings[0].value = "postgres:17.6";
        expect(AppTemplateUtils.mapTemplateInputValuesToApp(template, template.inputSettings)).toMatchObject({
            containerImageSource: "postgres:17.6",
            postgresMajor: null,
        });
        const other = getPostgresAppTemplate();
        const major = other.inputSettings.find(({ key }) => key === "postgresMajor");
        if (major) major.value = 17;
        expect(() => AppTemplateUtils.mapTemplateInputValuesToApp(other, other.inputSettings)).toThrow(
            "Fastploy does not run PostgreSQL 17.",
        );
    });

    it("puts a database on the version chosen: PostgreSQL's major, another engine's pinned image", async () => {
        const { mysqlAppTemplate } = await import("@/shared/templates/databases/mysql.template");
        const { postgreAppTemplate } = await import("@/shared/templates/databases/postgres.template");
        const { withVersion } = await import("./app-template.utils");
        const setting = (template: AppTemplateModel, key: string) =>
            template.templates[0].inputSettings.find((input) => input.key === key)?.value;

        const mysql = withVersion(structuredClone(mysqlAppTemplate), "8.4");
        expect(setting(mysql, "containerImageSource")).toMatch(/^mysql:8\.4\.\d+@sha256:/);
        expect(setting(mysqlAppTemplate, "containerImageSource")).toMatch(/^mysql:9\.7\./);
        expect(setting(withVersion(structuredClone(postgreAppTemplate), "19"), "postgresMajor")).toBe(19);
        expect(withVersion(mysqlAppTemplate, undefined)).toBe(mysqlAppTemplate);
    });

    it("refuses a version the template does not offer, naming the ones it does", async () => {
        const { mysqlAppTemplate } = await import("@/shared/templates/databases/mysql.template");
        const { redisAppTemplate } = await import("@/shared/templates/databases/redis.template");
        const { withVersion } = await import("./app-template.utils");
        expect(() => withVersion(structuredClone(mysqlAppTemplate), "5.7")).toThrow(
            "Fastploy runs MySQL 9.7 or MySQL 8.4.",
        );
        expect(() => withVersion(structuredClone(redisAppTemplate), "mysql:8.4")).toThrow("Fastploy runs Redis 8.10.");
        const versionless = { ...structuredClone(redisAppTemplate), versions: undefined };
        expect(() => withVersion(versionless, "8.10")).toThrow("Redis has no version to choose.");
    });

    it("refuses a Volume smaller than the database's engine needs", async () => {
        const { postgreAppTemplate } = await import("@/shared/templates/databases/postgres.template");
        const { redisAppTemplate } = await import("@/shared/templates/databases/redis.template");
        const { checkDatabaseSize } = await import("./app-template.utils");
        const size = { cpuReservation: null, memoryReservation: null, volumeSize: 2_048 };
        expect(() => checkDatabaseSize(postgreAppTemplate, size)).toThrow("A PostgreSQL Volume needs at least 4 GB.");
        expect(checkDatabaseSize(redisAppTemplate, size)).toBe(size);
    });
});

describe("what a template's post-create function changed", () => {
    const at = new Date(0);
    const created = () =>
        createTestApp({
            id: "docmost",
            variables: { APP_URL: "https://docs.example.com" },
            appPorts: [{ id: "port-1", appId: "docmost", port: 3000, protocol: "TCP", createdAt: at, updatedAt: at }],
            appVolumes: [
                {
                    id: "volume-1",
                    appId: "docmost",
                    containerMountPath: "/data",
                    size: 1_024,
                    shareWithOtherApps: false,
                    sharedAccess: false,
                    sharedVolumeId: null,
                    stackVolumeName: null,
                    readOnly: false,
                    createdAt: at,
                    updatedAt: at,
                } as never,
            ],
        });

    it("is nothing when it returns an App as it was created", () => {
        expect(AppTemplateUtils.changesOf(created(), created())).toEqual({
            fields: {},
            children: { appVolumes: [], appFileMounts: [], appPorts: [], publicPorts: [], appBasicAuths: [] },
        });
    });

    it("is the columns and variables it changed, and the children it added or edited", () => {
        const before = created();
        const after = created();
        after.replicas = 2;
        after.variables = { ...after.variables, REDIS_URL: "redis://cache:6379" };
        after.appPorts = [{ ...after.appPorts[0], port: 8080 }];
        const mount = { appId: "docmost", containerMountPath: "/config.toml", content: "secret = 1" };

        const { fields, children } = AppTemplateUtils.changesOf(before, {
            ...after,
            appFileMounts: [mount],
        } as never);

        expect(fields).toEqual({ replicas: 2, variables: after.variables });
        expect(children.appVolumes).toEqual([]);
        expect(children.appPorts).toEqual([expect.objectContaining({ id: "port-1", port: 8080 })]);
        expect(children.appFileMounts).toEqual([mount]);
    });

    it("leaves variables out when the App it returns has none", () => {
        const { variables: _variables, ...withoutVariables } = created();
        expect(AppTemplateUtils.changesOf(created(), withoutVariables as never).fields).toEqual({});
    });
});

describe("a throwaway copy of a database, as a Test restore runs it", () => {
    const credentials = { database: "fastploy_verify", username: "fastploy_verify", password: "throwaway" };

    it("replaces the database, user and passwords, and the files that would set them, and keeps the rest", () => {
        expect(
            throwawayDatabaseVariables(
                "MARIADB",
                {
                    MARIADB_DATABASE: "app",
                    MYSQL_USER: "app",
                    MARIADB_PASSWORD_FILE: "/run/secrets/password",
                    MARIADB_ROOT_PASSWORD: "root-secret",
                    TZ: "UTC",
                },
                credentials,
            ),
        ).toEqual({
            MARIADB_DATABASE: "fastploy_verify",
            MYSQL_DATABASE: "fastploy_verify",
            MARIADB_USER: "fastploy_verify",
            MYSQL_USER: "fastploy_verify",
            MARIADB_PASSWORD: "throwaway",
            MYSQL_PASSWORD: "throwaway",
            MARIADB_ROOT_PASSWORD: "throwaway",
            MYSQL_ROOT_PASSWORD: "throwaway",
            TZ: "UTC",
        });
    });

    it("gives ClickHouse no database of its own, for the restore creates the ones its Backup holds", () => {
        expect(
            throwawayDatabaseVariables(
                "CLICKHOUSE",
                { CLICKHOUSE_DB: "app", CLICKHOUSE_USER: "app", CLICKHOUSE_PASSWORD: "secret" },
                credentials,
            ),
        ).toEqual({ CLICKHOUSE_USER: "fastploy_verify", CLICKHOUSE_PASSWORD: "throwaway" });
    });

    it("refuses an App that is not a database Backups support", () => {
        expect(() => throwawayDatabaseVariables("APP", {}, credentials)).toThrow(
            "This App doesn't support database Backups.",
        );
    });
});

describe("the accounts a database's image makes from its variables", () => {
    const accounts = (appType: string, variables: Record<string, string>) => databaseAccounts({ appType, variables });

    it("is PostgreSQL's user, postgres unless one is named", () => {
        expect(accounts("POSTGRES", { POSTGRES_PASSWORD: "pw" })).toEqual([
            { role: "user", username: "postgres", password: "pw" },
        ]);
    });

    it("is MySQL's user when it has a password, and root", () => {
        expect(accounts("MYSQL", { MYSQL_USER: "shop", MYSQL_PASSWORD: "pw", MYSQL_ROOT_PASSWORD: "rpw" })).toEqual([
            { role: "user", username: "shop", password: "pw" },
            { role: "root", username: "root", password: "rpw" },
        ]);
        expect(accounts("MARIADB", { MARIADB_USER: "shop", MARIADB_ROOT_PASSWORD: "rpw" })).toEqual([
            { role: "root", username: "root", password: "rpw" },
        ]);
    });

    it("is none for Redis or an App", () => {
        expect(accounts("REDIS", { REDIS_PASSWORD: "pw" })).toEqual([]);
        expect(accounts("APP", {})).toEqual([]);
    });
});
