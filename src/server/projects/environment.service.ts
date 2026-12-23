import { type Environment, Prisma } from "@prisma/client";
import type { CreateEnvironmentModel, EnvironmentType } from "@/shared/model/environment.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import { ResourceNameUtils } from "@/shared/utils/resource-name.utils";
import dataAccess from "../adapters/db.client";
import { APP_HOLDS_DATA } from "../apps/app-data.utils";
import { appDeletionSignal } from "../signals/app-deletion.signal";
import { EnvVarUtils } from "../utils/env-var.utils";
import { liveChanges } from "../utils/live-changes.utils";

class EnvironmentService {
    async getAllForProject(organizationId: string, projectId: string) {
        return dataAccess.client.environment.findMany({
            where: { organizationId, projectId },
            include: { compute: { select: { id: true, name: true, status: true } } },
            orderBy: [{ type: "asc" }, { name: "asc" }],
        });
    }

    /** As getAllForProject, with the Servers of each Compute that match counted in the same statement. */
    async getAllForProjectWithServers(
        organizationId: string,
        projectId: string,
        servers: Prisma.ComputeNodeWhereInput,
    ) {
        return dataAccess.client.environment.findMany({
            where: { organizationId, projectId },
            include: {
                compute: {
                    select: { id: true, name: true, status: true, _count: { select: { nodes: { where: servers } } } },
                },
            },
            orderBy: [{ type: "asc" }, { name: "asc" }],
        });
    }

    /** As getAllForProject, with the Apps of each Environment counted in the same statement. */
    async getAllForProjectWithAppCounts(organizationId: string, projectId: string) {
        const environments = await dataAccess.client.environment.findMany({
            where: { organizationId, projectId },
            include: {
                compute: { select: { id: true, name: true, status: true } },
                _count: { select: { apps: true } },
            },
            orderBy: [{ type: "asc" }, { name: "asc" }],
        });
        return environments.map(({ _count, ...environment }) => ({ ...environment, appCount: _count.apps }));
    }

    /** The breadcrumb shows the Environment as a compact chip while it is one. */
    async countForProject(projectId: string) {
        return dataAccess.client.environment.count({ where: { projectId } });
    }

    async getByIdForOrganization(organizationId: string, environmentId: string) {
        return dataAccess.client.environment.findFirst({
            where: { id: environmentId, organizationId },
            include: { project: true, compute: true },
        });
    }

    async create(
        organizationId: string,
        projectId: string,
        input: Omit<CreateEnvironmentModel, "type"> & { type: EnvironmentType | "PREVIEW" },
        tx?: Prisma.TransactionClient,
    ): Promise<Environment> {
        const client = tx ?? dataAccess.client;
        const [project, compute] = await Promise.all([
            client.project.findFirst({ where: { id: projectId, organizationId }, select: { id: true } }),
            client.compute.findFirst({ where: { id: input.computeId, organizationId }, select: { id: true } }),
        ]);
        if (!project || !compute) throw new ServiceException("Project or Compute not found.");

        const slug = this.toSlug(input.name);
        let environment: Environment;
        try {
            environment = await client.environment.create({
                data: {
                    id: ResourceNameUtils.toEnvironmentId(`${projectId}-${input.name}`),
                    organizationId,
                    projectId,
                    computeId: input.computeId,
                    name: input.name,
                    slug,
                    type: input.type,
                },
            });
        } catch (error: unknown) {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
                throw new ServiceException("An Environment with this name already exists in the Project.");
            }
            throw error;
        }

        if (!tx) this.invalidate(organizationId);
        return environment;
    }

    async delete(organizationId: string, environmentId: string, confirmationName: string) {
        const environment = await dataAccess.client.environment.findFirst({
            where: { id: environmentId, organizationId },
            include: { _count: { select: { apps: true } }, previewingApps: { select: { name: true } } },
        });
        if (!environment) throw new ServiceException("Environment not found.");
        if (environment.name !== confirmationName) {
            throw new ServiceException("Enter the Environment name exactly to confirm deletion.");
        }
        // Turning previews off or moving them deletes the previews, so none is left behind.
        if (environment.previewingApps.length > 0) {
            const names = environment.previewingApps.map(({ name }) => name).join(", ");
            throw new ServiceException(
                `Pull request previews of ${names} run in this Environment. Turn them off or choose another Preview Environment first.`,
            );
        }
        if (environment._count.apps > 0) throw new ServiceException("Delete the Environment's Apps first.");
        if (environment.protected)
            throw new ServiceException("Turn off deletion protection before deleting this Environment.");
        try {
            await dataAccess.client.environment.delete({ where: { id: environment.id } });
        } finally {
            this.invalidate(organizationId);
        }
    }

    /**
     * The App deletion reconciler removes the Apps with their databases and Volumes, then `continueDeletions` deletes
     * the Environment.
     */
    async deleteWithApps(environmentId: string) {
        const environment = await dataAccess.client.environment.update({
            where: { id: environmentId },
            data: { deletionRequestedAt: new Date() },
            select: { organizationId: true, projectId: true },
        });
        try {
            await this.markAppsForDeletion(environmentId);
        } finally {
            this.invalidate(environment.organizationId);
        }
        // The worker deletes the Apps now rather than at its next minute.
        await appDeletionSignal.publish({});
    }

    /** Run by the App deletion reconciler. A failure is logged and tried again a minute later. */
    async continueDeletions() {
        const environments = await dataAccess.client.environment.findMany({
            where: { deletionRequestedAt: { not: null } },
            select: { id: true, name: true, organizationId: true, _count: { select: { apps: true } } },
        });
        await mapConcurrent(environments, 4, async (environment) => {
            try {
                if (environment._count.apps > 0) await this.markAppsForDeletion(environment.id);
                else await this.delete(environment.organizationId, environment.id, environment.name);
            } catch (error) {
                console.error(`Environment ${environment.id} could not be removed after its Apps`, error);
            }
        });
    }

    private markAppsForDeletion(environmentId: string) {
        return dataAccess.client.app.updateMany({
            where: { environmentId, deletionStatus: null },
            data: { deletionStatus: "PENDING", deletionError: null, deletionRequestedAt: new Date() },
        });
    }

    async getSharedVariables(organizationId: string, environmentId: string): Promise<string> {
        const environment = await this.getByIdForOrganization(organizationId, environmentId);
        if (!environment) throw new ServiceException("Environment not found.");
        const shared = await dataAccess.client.environmentVariables.findUnique({ where: { environmentId } });
        return EnvVarUtils.serialize(EnvVarUtils.decrypt(shared?.encryptedVariables));
    }

    /** Apps pick changes up on their next Deployment. */
    async saveSharedVariables(organizationId: string, environmentId: string, text: string) {
        const environment = await this.getByIdForOrganization(organizationId, environmentId);
        if (!environment) throw new ServiceException("Environment not found.");
        const encryptedVariables = EnvVarUtils.encrypt(EnvVarUtils.parse(text));
        await dataAccess.client.environmentVariables.upsert({
            where: { environmentId },
            create: { environmentId, encryptedVariables },
            update: { encryptedVariables },
        });
    }

    /** Never their values. */
    async getSharedVariableNames(organizationId: string, environmentId: string): Promise<string[]> {
        return Object.keys(EnvVarUtils.parse(await this.getSharedVariables(organizationId, environmentId)));
    }

    /** Holds a lock on the Environment's variables, so two changes at once both land. */
    async setSharedValues(
        organizationId: string,
        environmentId: string,
        changes: Record<string, string | null>,
    ): Promise<string[]> {
        const environment = await this.getByIdForOrganization(organizationId, environmentId);
        if (!environment) throw new ServiceException("Environment not found.");
        return dataAccess.client.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`shared-variables:${environmentId}`}))`;
            const stored = await tx.environmentVariables.findUnique({ where: { environmentId } });
            const variables = EnvVarUtils.withChanges(EnvVarUtils.decrypt(stored?.encryptedVariables), changes);
            const encryptedVariables = EnvVarUtils.encrypt(variables);
            await tx.environmentVariables.upsert({
                where: { environmentId },
                create: { environmentId, encryptedVariables },
                update: { encryptedVariables },
            });
            return Object.keys(variables);
        });
    }

    /**
     * Run whenever a rollout of the App ends, however it ended. The first time an App of the Environment holds data
     * (APP_HOLDS_DATA), deletion protection turns on, once: someone who turns it off later keeps it off. Environment
     * Previews are deleted with their pull request, so they never take it.
     */
    async markDeployed(appId: string) {
        const environment = await dataAccess.client.environment.findFirst({
            where: { apps: { some: { id: appId, ...APP_HOLDS_DATA } }, deployedAt: null, type: { not: "PREVIEW" } },
            select: { id: true, organizationId: true },
        });
        if (!environment) return;
        const { count } = await dataAccess.client.environment.updateMany({
            where: { id: environment.id, deployedAt: null },
            data: { deployedAt: new Date(), protected: true },
        });
        if (count > 0) this.invalidate(environment.organizationId);
    }

    async setProtection(organizationId: string, environmentId: string, protectedEnvironment: boolean) {
        const environment = await dataAccess.client.environment.findFirst({
            where: { id: environmentId, organizationId },
            select: { id: true, projectId: true },
        });
        if (!environment) throw new ServiceException("Environment not found.");
        const updated = await dataAccess.client.environment.update({
            where: { id: environment.id },
            data: { protected: protectedEnvironment },
        });
        this.invalidate(organizationId);
        return updated;
    }

    private toSlug(name: string) {
        return ResourceNameUtils.toSnakeCase(name).replaceAll("_", "-") || "environment";
    }

    private invalidate(organizationId: string) {
        liveChanges.publish({ topic: "organization", id: organizationId, kind: "projects" });
    }
}

const environmentService = new EnvironmentService();
export default environmentService;
