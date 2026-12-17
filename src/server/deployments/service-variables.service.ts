import type { Prisma } from "@prisma/client";
import { DATABASE_BACKUP_APP_TYPES } from "@/shared/model/backup-policy-edit.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { databaseReferenceNames, referenceName } from "@/shared/utils/reference-variable.utils";
import { ResourceNameUtils } from "@/shared/utils/resource-name.utils";
import dataAccess from "../adapters/db.client";
import { AppTemplateUtils } from "../apps/app-template.utils";
import { POOLER_PORTS, pooledConnectionUrls, poolerHostname } from "../apps/connection-pooler.utils";
import { type EnvVariables, EnvVarUtils } from "../utils/env-var.utils";
import {
    appsByReferenceName,
    type ReferenceVariable,
    referenceVariables,
    resolveDeploymentVariables,
} from "./deployment-variables.utils";

const serviceQuery = {
    select: {
        id: true,
        name: true,
        appType: true,
        connectionPooling: true,
        startCommand: true,
        encryptedVariables: true,
        appPorts: { select: { port: true, protocol: true }, orderBy: [{ createdAt: "asc" }, { port: "asc" }] },
        domains: { select: { hostname: true, pathPrefix: true }, orderBy: { createdAt: "asc" } },
        stackMemberships: { select: { serviceName: true }, take: 1 },
    },
} satisfies Pick<Prisma.AppFindManyArgs, "select">;

type ServiceApp = Prisma.AppGetPayload<typeof serviceQuery>;
type Service = { app: ServiceApp; variables: EnvVariables };
export type ServiceDirectory = (name: string) => Promise<Service | undefined>;
type Lookup = { directory: ServiceDirectory; shared: EnvVariables };

/**
 * Their own variables, resolved, and HOST, PORT and URL, plus a database's connection settings. A variable of the
 * service wins over a built-in of the same name.
 */
class ServiceVariablesService {
    /** Read in one query on the first lookup: share one directory across every reference and App resolved together. */
    directory(environmentId: string, tx?: Prisma.TransactionClient): ServiceDirectory {
        const client = tx ?? dataAccess.client;
        let apps: Promise<Map<string, ServiceApp>> | undefined;
        const services = new Map<string, Service | undefined>();
        return async (name) => {
            if (!services.has(name)) {
                apps ??= client.app
                    .findMany({ where: { environmentId }, ...serviceQuery })
                    .then((rows) => appsByReferenceName(rows));
                const app = (await apps).get(name);
                services.set(name, app && { app, variables: EnvVarUtils.decrypt(app.encryptedVariables) });
            }
            return services.get(name);
        };
    }

    /**
     * What a variable of `appId` can reference in each other App of its Environment: the App's own variable names and
     * the built-in ones it offers, never a value.
     */
    async referenceNames(environmentId: string, appId: string) {
        const apps = await dataAccess.client.app.findMany({
            where: { environmentId, id: { not: appId } },
            ...serviceQuery,
            orderBy: { name: "asc" },
        });
        return apps.map((app) => ({
            appId: app.id,
            service: referenceName(app),
            appName: app.name,
            names: [...new Set([...Object.keys(EnvVarUtils.decrypt(app.encryptedVariables)), ...builtInNames(app)])],
        }));
    }

    /** A reference to a missing service or name is left out, so the Deployment reports it. */
    async forReferences(
        directory: ServiceDirectory,
        variables: EnvVariables,
        shared: EnvVariables,
    ): Promise<Record<string, EnvVariables>> {
        return this.resolveAll({ directory, shared }, referenceVariables(Object.values(variables)), []);
    }

    /** For its tasks to wait for. */
    async endpoints(directory: ServiceDirectory, variables: EnvVariables) {
        const endpoints = new Set<string>();
        for (const [reference, service] of await referencedServices(directory, variables)) {
            if (reference.name === "POOLED_URL" && service?.app.connectionPooling) {
                endpoints.add(`${poolerHostname(service.app.id)}:${POOLER_PORTS.transaction}`);
                continue;
            }
            const [host, port] = service ? [builtIn(service, "HOST"), namedBuiltIn(service, reference, "PORT")] : [];
            if (host && port) endpoints.add(`${host}:${port}`);
        }
        return [...endpoints];
    }

    async databases(directory: ServiceDirectory, variables: EnvVariables) {
        const databases = new Map<string, { id: string; name: string }>();
        for (const [reference, service] of await referencedServices(directory, variables)) {
            if (service && DATABASE_BACKUP_APP_TYPES.includes(service.app.appType))
                databases.set(service.app.id, { id: service.app.id, name: reference.service });
        }
        return [...databases.values()];
    }

    /** Following only the references a value needs lets two services point at each other. */
    private async valueOf(lookup: Lookup, reference: ReferenceVariable, chain: string[]): Promise<string | undefined> {
        const key = `${reference.service}.${reference.name}`;
        if (chain.includes(key))
            throw new ServiceException(`These references depend on each other: ${[...chain, key].join(" → ")}.`);
        const service = await lookup.directory(reference.service);
        if (!service) return undefined;
        if (!Object.hasOwn(service.variables, reference.name)) return namedBuiltIn(service, reference);
        const value = service.variables[reference.name];
        const services = await this.resolveAll(lookup, referenceVariables([value]), [...chain, key]);
        return resolveDeploymentVariables({ app: { value }, shared: lookup.shared, services }).variables.value;
    }

    private async resolveAll(lookup: Lookup, references: ReferenceVariable[], chain: string[]) {
        const values = await Promise.all(references.map((reference) => this.valueOf(lookup, reference, chain)));
        const grouped: Record<string, EnvVariables> = {};
        for (const [index, reference] of references.entries()) group(grouped, reference, values[index]);
        return grouped;
    }
}

async function referencedServices(directory: ServiceDirectory, variables: EnvVariables) {
    const references = referenceVariables(Object.values(variables));
    const services = await Promise.all(references.map((reference) => directory(reference.service)));
    return references.map((reference, index) => [reference, services[index]] as const);
}

function group(values: Record<string, EnvVariables>, { service, name }: ReferenceVariable, value?: string) {
    if (value !== undefined) values[service] = { ...values[service], [name]: value };
}

/** A database's settings that can't make its value name the reference, so people know which one to fix. */
function namedBuiltIn(service: Service, reference: ReferenceVariable, name = reference.name) {
    try {
        return builtIn(service, name);
    } catch (error) {
        if (!(error instanceof ServiceException)) throw error;
        throw new ServiceException(`${reference.service}.${reference.name} can't be read: ${error.message}`);
    }
}

/** The names `builtIn` answers for the App. */
function builtInNames(app: ServiceApp): string[] {
    const general = ["HOST", ...(app.appPorts[0] ? ["PORT"] : []), ...(app.domains[0] ? ["URL", "PUBLIC_HOST"] : [])];
    if (app.appType === "APP") return general;
    return [...general, ...databaseReferenceNames(app)];
}

/**
 * Computed only when a reference asks. A pooled PostgreSQL database also offers POOLED_URL, through PgBouncer in
 * transaction mode.
 */
function builtIn({ app, variables }: Service, name: string): string | undefined {
    const host = app.stackMemberships[0]?.serviceName ?? ResourceNameUtils.toPrivateDomain(app.id);
    const appDomain = app.domains[0];
    const general: EnvVariables = {
        HOST: host,
        ...(app.appPorts[0] ? { PORT: String(app.appPorts[0].port) } : {}),
        ...(appDomain
            ? {
                  URL: `https://${appDomain.hostname}${appDomain.pathPrefix === "/" ? "" : appDomain.pathPrefix}`,
                  PUBLIC_HOST: appDomain.hostname,
              }
            : {}),
    };
    if (Object.hasOwn(general, name) || app.appType === "APP") return general[name];
    return databaseVariables(app, variables, host)[name];
}

function databaseVariables(app: ServiceApp, variables: EnvVariables, host: string): EnvVariables {
    const database = AppTemplateUtils.getDatabaseModelFromApp({ ...app, variables }, host);
    const connection = { PORT: String(database.port), PASSWORD: database.password };
    if (app.appType === "REDIS") return { ...connection, URL: database.internalConnectionUrl };
    return {
        ...connection,
        DATABASE_URL: database.internalConnectionUrl,
        ...(app.appType === "POSTGRES" && app.connectionPooling
            ? { POOLED_URL: pooledConnectionUrls(app.id, database).transaction }
            : {}),
        USER: database.username,
        DATABASE: database.databaseName,
    };
}

const serviceVariablesService = new ServiceVariablesService();
export default serviceVariablesService;
