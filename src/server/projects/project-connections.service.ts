import type { StackSpec } from "@/shared/model/stack.model";
import dataAccess from "../adapters/db.client";
import { CryptoUtils } from "../utils/crypto.utils";
import { type EnvVariables, EnvVarUtils } from "../utils/env-var.utils";
import { type AppConnection, getEnvironmentConnections } from "./project-network-dependencies.utils";

/**
 * A drawing of connections: an App whose variables can't be read draws none rather than failing the canvas or the
 * Projects list, which its Deployments and pending changes report instead.
 */
function readable(encrypted: string | null | undefined): EnvVariables {
    try {
        return EnvVarUtils.decrypt(encrypted);
    } catch {
        return {};
    }
}

function specOf(encrypted: string | undefined): StackSpec | undefined {
    try {
        return encrypted ? (JSON.parse(CryptoUtils.decrypt(encrypted)) as StackSpec) : undefined;
    } catch {
        return undefined;
    }
}

type Membership = { appId: string; stackId: string; serviceName: string; createdAt: Date };

/** An imported Compose file's `depends_on`, between the Apps its services became. */
function dependenciesOf(encryptedSpec: string | undefined, members: Membership[]) {
    const services = specOf(encryptedSpec)?.services ?? [];
    const appOf = new Map(members.map(({ serviceName, appId }) => [serviceName, appId]));
    return services.flatMap(({ name, dependsOn }) => {
        const source = appOf.get(name);
        return source
            ? dependsOn.flatMap((target) => appOf.get(target) ?? []).map((target) => ({ source, target }))
            : [];
    });
}

/** The variables a Preview runs with are its source App's Preview variables, read only when a Preview is shown. */
async function previewVariablesOf(sourceIds: string[]) {
    if (sourceIds.length === 0) return new Map<string, string | null>();
    const sources = await dataAccess.client.app.findMany({
        where: { id: { in: sourceIds } },
        select: { id: true, encryptedPreviewVariables: true },
    });
    return new Map(sources.map(({ id, encryptedPreviewVariables }) => [id, encryptedPreviewVariables]));
}

/** The newest draft of each imported Stack the Apps belong to, read only when an App belongs to a Stack. */
async function importedSpecsOf(organizationId: string, stackIds: string[]) {
    if (stackIds.length === 0) return new Map<string, string | undefined>();
    const stacks = await dataAccess.client.stack.findMany({
        where: { organizationId, id: { in: stackIds }, configurationMode: "IMPORTED" },
        select: { id: true, drafts: { orderBy: { createdAt: "desc" }, take: 1, select: { encryptedSpec: true } } },
    });
    return new Map(stacks.map(({ id, drafts }) => [id, drafts[0]?.encryptedSpec]));
}

/** The canvas, an App's Connects to and a Project card's preview all read their connections here. */
class ProjectConnectionsService {
    /** Every connection between the Apps of each Environment; callers keep those whose two Apps the person may read. */
    async forEnvironments(organizationId: string, environmentIds: string[]): Promise<Map<string, AppConnection[]>> {
        if (environmentIds.length === 0) return new Map();
        const inEnvironments = { environmentId: { in: environmentIds }, environment: { organizationId } };
        const [apps, shared] = await Promise.all([
            dataAccess.client.app.findMany({
                where: inEnvironments,
                select: {
                    id: true,
                    name: true,
                    environmentId: true,
                    encryptedVariables: true,
                    previewSourceAppId: true,
                    stackMemberships: { select: { stackId: true, serviceName: true, createdAt: true } },
                },
                orderBy: { name: "asc" },
            }),
            dataAccess.client.environmentVariables.findMany({
                where: inEnvironments,
                select: { environmentId: true, encryptedVariables: true },
            }),
        ]);
        const memberships = apps.flatMap(({ id, stackMemberships }) =>
            stackMemberships.map((membership) => ({ ...membership, appId: id })),
        );
        const [previewVariables, importedSpecs] = await Promise.all([
            previewVariablesOf([...new Set(apps.flatMap(({ previewSourceAppId }) => previewSourceAppId ?? []))]),
            importedSpecsOf(organizationId, [...new Set(memberships.map(({ stackId }) => stackId))]),
        ]);
        const sharedOf = new Map(
            shared.map(({ environmentId, encryptedVariables }) => [environmentId, encryptedVariables]),
        );
        return new Map(
            environmentIds.map((environmentId) => {
                const own = apps.filter((app) => app.environmentId === environmentId);
                const ownIds = new Set(own.map(({ id }) => id));
                const members = memberships.filter(({ appId }) => ownIds.has(appId));
                const connectionApps = own.map(({ id, name, previewSourceAppId, encryptedVariables }) => ({
                    id,
                    name,
                    environmentId,
                    variables: readable(
                        previewSourceAppId ? previewVariables.get(previewSourceAppId) : encryptedVariables,
                    ),
                }));
                const aliases = members.map(({ appId, serviceName, createdAt }) => ({
                    appId,
                    name: serviceName,
                    createdAt,
                }));
                const dependencies = [...importedSpecs].flatMap(([stackId, encryptedSpec]) =>
                    dependenciesOf(
                        encryptedSpec,
                        members.filter((member) => member.stackId === stackId),
                    ),
                );
                const connections = getEnvironmentConnections(
                    connectionApps,
                    readable(sharedOf.get(environmentId)),
                    aliases,
                    dependencies,
                );
                return [environmentId, connections];
            }),
        );
    }
}

const projectConnectionsService = new ProjectConnectionsService();
export default projectConnectionsService;
