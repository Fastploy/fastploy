import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type * as z from "zod";
import {
    type AppExecutionModel,
    type AppExtendedSaveModel,
    appVolumeWriteZodModel,
    subItemWriteMeta,
} from "@/shared/model/app-extended.model";
import type {
    AppTemplateContentModel,
    AppTemplateInputSettingsModel,
    AppTemplateModel,
} from "@/shared/model/app-template.model";
import type { DatabaseSize } from "@/shared/model/database-size.model";
import {
    type DatabaseTemplateInfoModel,
    databaseTemplateInfoZodModel,
} from "@/shared/model/database-template-info.model";
import {
    AppBasicAuthModel,
    AppFileMountModel,
    AppModel,
    AppPortModel,
    AppPublicPortModel,
} from "@/shared/model/prisma.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { isPostgresMajor } from "@/shared/postgres/postgres-catalog";
import { databaseVersionsOf, minimumVolumeSizeOf } from "@/shared/templates/database-versions";
import { postgresTemplateImage } from "@/shared/templates/databases/postgres.template";
import { referenceName, referenceVariable, SELF_SERVICE } from "@/shared/utils/reference-variable.utils";
import { ResourceNameUtils } from "@/shared/utils/resource-name.utils";
import { SizeConverter } from "@/shared/utils/size-converter.utils";
import { postgresBaseImage } from "./postgres-images";

const SELF_REFERENCE = new RegExp(String.raw`\$\{\{\s*${SELF_SERVICE}\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}`, "g");

const childModels = {
    appVolumes: appVolumeWriteZodModel.array(),
    appFileMounts: AppFileMountModel.merge(subItemWriteMeta).array(),
    appPorts: AppPortModel.merge(subItemWriteMeta).array(),
    publicPorts: AppPublicPortModel.merge(subItemWriteMeta).array(),
    appBasicAuths: AppBasicAuthModel.merge(subItemWriteMeta).array(),
};

type ChildKey = keyof typeof childModels;
type TemplateChanges = {
    fields: Record<string, unknown>;
    children: { [Key in ChildKey]: z.output<(typeof childModels)[Key]> };
};

type DatabaseApp = Pick<AppExecutionModel, "id" | "appType" | "variables" | "containerArgs"> & {
    appPorts: { port: number; protocol?: string | null }[];
};

const eitherVersion = new Intl.ListFormat("en", { type: "disjunction" });

/**
 * The template on the version named: its pinned image, or for PostgreSQL its major, whose image the App gets when
 * it is created. Without one it keeps the recommended version.
 */
export function withVersion(template: AppTemplateModel, version: string | undefined): AppTemplateModel {
    if (version === undefined) return template;
    const versions = databaseVersionsOf(template);
    const chosen = versions.find(({ value }) => value === version);
    if (!chosen)
        throw new ServiceException(
            versions.length
                ? `Fastploy runs ${eitherVersion.format(versions.map(({ label }) => label))}.`
                : `${template.name} has no version to choose.`,
        );
    const inputs = template.templates.flatMap(({ inputSettings }) => inputSettings);
    const key = chosen.image ? "containerImageSource" : "postgresMajor";
    const input = inputs.find((setting) => setting.key === key);
    if (!input) throw new ServiceException(`${template.name} has no version to choose.`);
    input.value = chosen.image ?? Number(chosen.value);
    return template;
}

/** A new database's size, refused below the smallest Volume its engine works in. */
export function checkDatabaseSize(template: AppTemplateModel, size: DatabaseSize) {
    const minimum = minimumVolumeSizeOf(template);
    if (size.volumeSize < minimum)
        throw new ServiceException(
            `A ${template.name} Volume needs at least ${SizeConverter.convertBytesToReadableSize(SizeConverter.fromMegabytesToBytes(minimum))}.`,
        );
    return size;
}

export const AppTemplateUtils = {
    mapTemplateInputValuesToApp(appTemplate: AppTemplateContentModel, inputValues: AppTemplateInputSettingsModel[]) {
        AppTemplateUtils.populateRandomValues(inputValues);
        const envVariables = inputValues.filter((x) => x.isEnvVar);
        const otherConfigValues = inputValues.filter((x) => !x.isEnvVar);
        const app = {
            ...appTemplate.appModel,
            variables: {
                ...appTemplate.appModel.variables,
                ...Object.fromEntries(envVariables.map(({ key, value }) => [key, String(value)])),
            },
        };
        for (const configValue of otherConfigValues) {
            if (
                !Object.hasOwn(app, configValue.key) ||
                ["id", "projectId", "environmentId", "__proto__", "constructor", "prototype"].includes(configValue.key)
            ) {
                throw new ServiceException(`Unknown app template setting: ${configValue.key}`);
            }
            Reflect.set(app, configValue.key, configValue.value);
        }
        if (app.appType === "POSTGRES") {
            // A server caller's own image runs as it is, without the catalog's major and extensions.
            if (app.containerImageSource !== postgresTemplateImage) app.postgresMajor = null;
            else if (!isPostgresMajor(app.postgresMajor))
                throw new ServiceException(`Fastploy does not run PostgreSQL ${String(app.postgresMajor)}.`);
            else app.containerImageSource = postgresBaseImage(app.postgresMajor);
        }
        return app;
    },
    replacePlaceholdersInEnvVariablesWithDatabaseInfo(app: AppExecutionModel, databaseInfo: DatabaseTemplateInfoModel) {
        const placeholders: Record<string, string> = {
            databaseName: databaseInfo.databaseName,
            username: databaseInfo.username,
            password: databaseInfo.password,
            port: `${databaseInfo.port}`,
            hostname: databaseInfo.hostname,
        };
        app.variables = Object.fromEntries(
            Object.entries(app.variables).map(([name, value]) => [
                name,
                value.replaceAll(
                    /\{(databaseName|username|password|port|hostname)\}/g,
                    (_match, key: string) => placeholders[key],
                ),
            ]),
        );
    },
    referToSelf(app: Pick<AppExecutionModel, "id" | "name" | "variables">) {
        const own = referenceName(app);
        app.variables = Object.fromEntries(
            Object.entries(app.variables).map(([name, value]) => [
                name,
                value.replaceAll(SELF_REFERENCE, (_match, offered: string) => referenceVariable(own, offered)),
            ]),
        );
    },
    /**
     * Saving only the changes ends in the same rows as saving the whole App, without re-checking every Volume, port and
     * file.
     */
    changesOf(created: AppExecutionModel, updated: AppExtendedSaveModel): TemplateChanges {
        const app = AppModel.merge(subItemWriteMeta);
        const before: Record<string, unknown> = app.parse(created);
        const fields: Record<string, unknown> = Object.fromEntries(
            Object.entries(app.parse(updated)).filter(([key, value]) => !isDeepStrictEqual(value, before[key])),
        );
        if (updated.variables && !isDeepStrictEqual(updated.variables, created.variables))
            fields.variables = updated.variables;
        const changed = <Key extends ChildKey>(key: Key) => {
            const stored: { id?: string }[] = childModels[key].parse(created[key]);
            return childModels[key].parse(updated[key]).filter(
                (item: { id?: string }) =>
                    !isDeepStrictEqual(
                        item,
                        stored.find(({ id }) => id !== undefined && id === item.id),
                    ),
            );
        };
        return {
            fields,
            children: {
                appVolumes: changed("appVolumes"),
                appFileMounts: changed("appFileMounts"),
                appPorts: changed("appPorts"),
                publicPorts: changed("publicPorts"),
                appBasicAuths: changed("appBasicAuths"),
            },
        } as TemplateChanges;
    },
    populateRandomValues(inputValues: AppTemplateInputSettingsModel[]) {
        for (const input of inputValues) {
            if (input.randomGeneratedIfEmpty && !input.value) {
                input.value = crypto.randomBytes(16).toString("hex");
            }
        }
    },
    getRandomKey(hexCharsCount = 32): string {
        return crypto.randomBytes(hexCharsCount / 2).toString("hex");
    },
    getDatabaseModelFromApp(
        app: DatabaseApp,
        hostname: string = ResourceNameUtils.toPrivateDomain(app.id),
    ): DatabaseTemplateInfoModel {
        const template = databaseTemplates.get(app.appType);
        if (!template && app.appType !== "REDIS") {
            throw new ServiceException(
                app.appType === "APP"
                    ? "Cannot retrieve database information from an app."
                    : "Unknown database type, could not load database information.",
            );
        }
        const port = databasePort(app, template?.port ?? 6379);
        const returnVal = template
            ? databaseFromEnvironment(app, template, hostname, port)
            : redisFromArguments(app, hostname, port);
        const parseReturn = databaseTemplateInfoZodModel.safeParse(returnVal);
        if (!parseReturn.success) {
            console.error("Could not derive database settings from App template.");
            throw new ServiceException("Error parsing database info");
        }
        return parseReturn.data;
    },
};

/** ClickHouse gets no database: a restore creates the ones it holds. */
export function throwawayDatabaseVariables(
    appType: string,
    variables: Record<string, string>,
    credentials: { database: string; username: string; password: string },
): Record<string, string> {
    const template = databaseTemplates.get(appType);
    if (!template) throw new ServiceException("This App doesn't support database Backups.");
    const result = { ...variables };
    const set = (names: string[] | undefined, value: string | undefined) => {
        for (const name of names ?? []) {
            delete result[`${name}_FILE`];
            if (value === undefined) delete result[name];
            else result[name] = value;
        }
    };
    set(template.database, appType === "CLICKHOUSE" ? undefined : credentials.database);
    set(template.username, credentials.username);
    set(template.password, credentials.password);
    set(template.rootPassword, credentials.password);
    return result;
}

type DatabaseTemplate = {
    protocol: string;
    port: number;
    database: string[];
    username: string[];
    password: string[];
    rootPassword?: string[];
};

const mysqlEnvironment = {
    database: ["MYSQL_DATABASE"],
    username: ["MYSQL_USER"],
    password: ["MYSQL_PASSWORD"],
    rootPassword: ["MYSQL_ROOT_PASSWORD"],
    port: 3306,
};
const databaseTemplates = new Map<string, DatabaseTemplate>([
    ["MYSQL", { ...mysqlEnvironment, protocol: "mysql" }],
    [
        "MARIADB",
        {
            protocol: "mariadb",
            port: 3306,
            database: ["MARIADB_DATABASE", "MYSQL_DATABASE"],
            username: ["MARIADB_USER", "MYSQL_USER"],
            password: ["MARIADB_PASSWORD", "MYSQL_PASSWORD"],
            rootPassword: ["MARIADB_ROOT_PASSWORD", "MYSQL_ROOT_PASSWORD"],
        },
    ],
    [
        "POSTGRES",
        {
            protocol: "postgresql",
            port: 5432,
            database: ["POSTGRES_DB"],
            username: ["POSTGRES_USER"],
            password: ["POSTGRES_PASSWORD"],
        },
    ],
    [
        "MONGODB",
        {
            protocol: "mongodb",
            port: 27017,
            database: ["MONGO_INITDB_DATABASE"],
            username: ["MONGO_INITDB_ROOT_USERNAME"],
            password: ["MONGO_INITDB_ROOT_PASSWORD"],
        },
    ],
    [
        // DATABASE_URL uses ClickHouse's HTTP interface, which most of its clients speak.
        "CLICKHOUSE",
        {
            protocol: "http",
            port: 8123,
            database: ["CLICKHOUSE_DB"],
            username: ["CLICKHOUSE_USER"],
            password: ["CLICKHOUSE_PASSWORD"],
        },
    ],
]);

function databasePort(app: DatabaseApp, defaultPort: number): number {
    const tcpPorts = [
        ...new Set(app.appPorts.filter((entry) => (entry.protocol ?? "TCP") === "TCP").map((entry) => entry.port)),
    ];
    if (tcpPorts.includes(defaultPort)) return defaultPort;
    if (tcpPorts.length === 1) return tcpPorts[0];
    throw new ServiceException(
        `Configure the database TCP port in App ports. Expected ${defaultPort}, or one unambiguous custom TCP port.`,
    );
}

function readVariable(variables: Record<string, string>, names: string[]) {
    for (const name of names) {
        if (variables[`${name}_FILE`]) {
            throw new ServiceException(
                `Fastploy cannot read ${name}_FILE for database connections. Configure ${name} with the existing database value in App environment settings.`,
            );
        }
        const value = Object.hasOwn(variables, name) ? variables[name] : undefined;
        if (value) return value;
    }
    return undefined;
}

export type DatabaseAccount = { role: "user" | "root"; username: string; password: string };

/** The accounts a database's image makes from its variables when it starts with an empty data directory. */
export function databaseAccounts(app: Pick<DatabaseApp, "appType" | "variables">): DatabaseAccount[] {
    const template = databaseTemplates.get(app.appType);
    if (!template) return [];
    const read = (names: string[]) => readVariable(app.variables, names);
    const username = read(template.username) ?? (app.appType === "POSTGRES" ? "postgres" : undefined);
    const password = read(template.password);
    const rootPassword = template.rootPassword && read(template.rootPassword);
    const accounts: DatabaseAccount[] = [];
    if (username && password) accounts.push({ role: "user", username, password });
    if (rootPassword) accounts.push({ role: "root", username: "root", password: rootPassword });
    return accounts;
}

function databaseFromEnvironment(app: DatabaseApp, template: DatabaseTemplate, hostname: string, port: number) {
    const read = (names: string[]) => readVariable(app.variables, names);
    const requireValue = (value: string | undefined, names: string[]) => {
        if (!value)
            throw new ServiceException(
                `Database connection settings are incomplete. Configure ${names.join(" or ")} with the existing database value in App environment settings.`,
            );
        return value;
    };
    const configuredUsername = read(template.username);
    const username = configuredUsername ?? defaultUsername(app.appType, template);
    const passwordNames = template.rootPassword && !configuredUsername ? template.rootPassword : template.password;
    const databaseName = read(template.database) ?? defaultDatabase(app.appType, username);
    const credentials = {
        databaseName: requireValue(databaseName, template.database),
        username: requireValue(username, template.username),
        password: requireValue(read(passwordNames), passwordNames),
    };
    const auth = `${encodeURIComponent(credentials.username)}:${encodeURIComponent(credentials.password)}@`;
    const authSource = app.appType === "MONGODB" ? "?authSource=admin" : "";
    return {
        ...credentials,
        port,
        hostname,
        internalConnectionUrl: `${template.protocol}://${auth}${hostname}:${port}/${encodeURIComponent(credentials.databaseName)}${authSource}`,
    };
}

function defaultUsername(appType: string, template: DatabaseTemplate) {
    if (appType === "POSTGRES") return "postgres";
    if (appType === "CLICKHOUSE") return "default";
    return template.rootPassword ? "root" : undefined;
}

function defaultDatabase(appType: string, username: string | undefined) {
    const databases: Record<string, string | undefined> = {
        POSTGRES: username,
        MONGODB: "test",
        CLICKHOUSE: "default",
    };
    return databases[appType];
}

const VARIABLE_REFERENCE = /^\$\(([A-Za-z_][A-Za-z0-9_]*)\)$/;

function redisFromArguments(
    { containerArgs, variables }: Pick<AppExecutionModel, "containerArgs" | "variables">,
    hostname: string,
    port: number,
) {
    let password: unknown = "";
    if (containerArgs) {
        try {
            const args: unknown = JSON.parse(containerArgs);
            if (!Array.isArray(args)) throw new TypeError("Redis container arguments must be an array.");
            const index = args.indexOf("--requirepass");
            password = index < 0 ? "" : args[index + 1];
        } catch {
            console.error("Could not parse Redis container arguments.");
        }
    }
    const reference = typeof password === "string" ? VARIABLE_REFERENCE.exec(password) : null;
    if (reference) password = variables[reference[1]] ?? "";
    return {
        databaseName: "",
        username: "",
        password,
        port,
        hostname,
        // An empty user makes some clients, such as redis-cli before 8, send AUTH "" <password>, which Redis refuses.
        internalConnectionUrl:
            typeof password === "string" && password
                ? `redis://default:${encodeURIComponent(password)}@${hostname}:${port}`
                : `redis://${hostname}:${port}`,
    };
}
