import { Prisma, type Project } from "@prisma/client";
import type { ProjectCardApp } from "@/shared/contracts/app/projects";
import { type ProjectExtendedModel, projectAppSummarySelect } from "@/shared/model/project-extended.model";
import { sharesPublicPort } from "@/shared/model/public-database.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import type { UserSession } from "@/shared/model/sim-session.model";
import { UserGroupUtils } from "@/shared/utils/role.utils";
import dataAccess from "../adapters/db.client";
import { appDeletionSignal } from "../signals/app-deletion.signal";
import { type EnvVariables, EnvVarUtils } from "../utils/env-var.utils";
import { liveChanges } from "../utils/live-changes.utils";
import { eachApart } from "../utils/pass.utils";
import environmentService from "./environment.service";

type CardFactsRow = {
    id: string;
    appType: string;
    iconSource: string | null;
    publicDomain: string | null;
    encryptedVariables: string | null;
    hasDomain: boolean;
    hasPublicPort: boolean;
    deploymentId: string | null;
    triggeredBy: string | null;
};

type ProjectCardFacts = Omit<ProjectCardApp, "id" | "environmentId">;

/** A database is public while it has a public domain and a port the Internet reaches it on, as the canvas shows it. */
function cardFactsOf(row: CardFactsRow): ProjectCardFacts {
    const hasPort = sharesPublicPort(row.appType) || row.hasPublicPort;
    return {
        appType: row.appType,
        iconSource: row.iconSource,
        public: row.hasDomain || (row.publicDomain !== null && hasPort),
        lastDeployment: row.deploymentId ? { id: row.deploymentId, triggeredBy: row.triggeredBy } : null,
    };
}

/**
 * The variables a card's preview finds connections in. A preview is a picture: an App whose variables can't be read
 * draws no connections rather than failing the whole Projects list, which only its own canvas should.
 */
function previewVariablesOf(row: CardFactsRow): EnvVariables {
    try {
        return EnvVarUtils.decrypt(row.encryptedVariables);
    } catch {
        return {};
    }
}

class ProjectService {
    /**
     * Takes longer than a request may, so this returns once the App deletion reconciler has begun. Deleting again
     * restarts Apps that ran out of attempts and keeps counting from the first request. `withoutLastBackup` skips the
     * last Backup schedules otherwise take, for when one failed, such as a database whose full disk keeps it from
     * starting.
     */
    async deleteById(
        organizationId: string,
        projectId: string,
        confirmationName: string,
        withoutLastBackup = false,
    ): Promise<void> {
        const existing = await this.getById(organizationId, projectId);
        if (existing.name !== confirmationName) {
            throw new ServiceException("Enter the Project name exactly to confirm deletion.");
        }
        const environments = await dataAccess.client.environment.findMany({
            where: { organizationId, projectId },
            select: { protected: true },
        });
        if (environments.some((environment) => environment.protected)) {
            throw new ServiceException("Turn off deletion protection on every Environment first.");
        }
        const appCount = await dataAccess.client.app.count({ where: { projectId } });
        await dataAccess.client.project.update({
            where: { id: projectId },
            data: {
                deletionRequestedAt: new Date(),
                deletionAppCount: existing.deletionAppCount ?? appCount,
                deletionError: null,
            },
        });
        await this.markAppsForDeletion(projectId, true, withoutLastBackup);
        liveChanges.publish({ topic: "organization", id: organizationId, kind: "projects" });
        // The worker deletes the Apps now rather than at its next minute.
        await appDeletionSignal.publish({});
    }

    /** Run by the App deletion reconciler. */
    async continueDeletions() {
        const projects = await dataAccess.client.project.findMany({
            where: { deletionRequestedAt: { not: null } },
            select: { id: true },
        });
        await eachApart(
            projects,
            4,
            ({ id }) => `Project ${id} could not be removed.`,
            async ({ id }) => {
                await this.markAppsForDeletion(id, false);
                await this.finishDeletion(id);
            },
        );
    }

    /** `retry` also restarts Apps whose deletion failed. */
    private async markAppsForDeletion(projectId: string, retry: boolean, withoutLastBackup = false) {
        await dataAccess.client.app.updateMany({
            where: {
                projectId,
                OR: [{ deletionStatus: null }, ...(retry ? [{ deletionStatus: { in: ["PENDING", "FAILED"] } }] : [])],
            },
            data: {
                deletionStatus: "PENDING",
                deletionError: null,
                deletionAttempts: 0,
                deletionRequestedAt: new Date(),
                ...(withoutLastBackup ? { deletionSkipsLastBackup: true } : {}),
            },
        });
    }

    /** A failure is kept on the Project for its card; the reconciler tries again a minute later. */
    private async finishDeletion(projectId: string) {
        if ((await dataAccess.client.app.count({ where: { projectId } })) > 0) return;
        const project = await dataAccess.client.project.findUnique({
            where: { id: projectId },
            select: { organizationId: true },
        });
        if (!project) return;
        try {
            await dataAccess.client.project.deleteMany({ where: { id: projectId } });
        } catch (error) {
            console.error(`Project ${projectId} could not be removed after its Apps`, error);
            await dataAccess.client.project.updateMany({
                where: { id: projectId },
                data: {
                    deletionError: "Fastploy could not remove the Project. It tries again every minute.",
                },
            });
        } finally {
            liveChanges.publish({ topic: "organization", id: project.organizationId, kind: "projects" });
        }
    }

    async getAll(organizationId: string): Promise<ProjectExtendedModel[]> {
        return dataAccess.client.project.findMany({
            where: { organizationId },
            include: { apps: { select: projectAppSummarySelect }, environments: true },
            orderBy: { name: "asc" },
        });
    }

    /**
     * What the Projects' cards draw of these Apps of the Organization, in one read however many there are: the logo,
     * whether the Internet reaches the App, and its newest Deployment and who started it. Apart from those, the
     * variables of the `previewAppIds` among them, from which a card's canvas preview finds the connections between
     * Apps; they are for the server only.
     */
    async getCardFacts(
        organizationId: string,
        appIds: string[],
        previewAppIds: ReadonlySet<string>,
    ): Promise<{ facts: Map<string, ProjectCardFacts>; variables: Map<string, EnvVariables> }> {
        if (appIds.length === 0) return { facts: new Map(), variables: new Map() };
        const rows = await dataAccess.client.$queryRaw<CardFactsRow[]>`
            SELECT app."id", app."appType", app."iconSource", app."publicDomain", app."encryptedVariables",
                EXISTS (SELECT 1 FROM "AppDomain" AS domain WHERE domain."appId" = app."id") AS "hasDomain",
                EXISTS (SELECT 1 FROM "AppPublicPort" AS port WHERE port."appId" = app."id") AS "hasPublicPort",
                latest."id" AS "deploymentId", latest."triggeredBy"
            FROM "App" AS app
            JOIN "Project" AS project ON project."id" = app."projectId" AND project."organizationId" = ${organizationId}
            LEFT JOIN LATERAL (
                SELECT deployment."id", deployment."triggeredBy" FROM "AppDeployment" AS deployment
                WHERE deployment."appId" = app."id" ORDER BY deployment."sequence" DESC LIMIT 1
            ) AS latest ON true
            WHERE app."id" IN (${Prisma.join(appIds)})`;
        return {
            facts: new Map(rows.map((row) => [row.id, cardFactsOf(row)])),
            variables: new Map(
                rows.filter(({ id }) => previewAppIds.has(id)).map((row) => [row.id, previewVariablesOf(row)]),
            ),
        };
    }

    /** What an API key of theirs can be limited to. */
    async getReadable(session: UserSession) {
        const projects = await this.getAll(session.organizationId);
        return projects
            .filter((project) => UserGroupUtils.sessionHasReadAccessToProject(session, project.id))
            .map(({ id, name }) => ({ id, name }));
    }

    async getById(organizationId: string, id: string): Promise<Project> {
        return dataAccess.client.project.findFirstOrThrow({ where: { id, organizationId } });
    }

    async getByIdOrUndefined(organizationId: string, id: string): Promise<Project | null> {
        return dataAccess.client.project.findFirst({ where: { id, organizationId } });
    }

    async getByIdSystem(id: string): Promise<Project> {
        return dataAccess.client.project.findUniqueOrThrow({ where: { id } });
    }

    /** `name`, or the first of "name 2", "name 3"… no Project of the Organization has, but one being deleted may. */
    async unusedName(organizationId: string, name: string): Promise<string> {
        const taken = await dataAccess.client.project.findMany({
            where: { organizationId, name: { startsWith: name }, deletionRequestedAt: null },
            select: { name: true },
        });
        const names = new Set(taken.map((project) => project.name));
        let candidate = name;
        for (let number = 2; names.has(candidate); number++) candidate = `${name} ${number}`;
        return candidate;
    }

    /** Made together or not at all. */
    async create(organizationId: string, computeId: string, name: string): Promise<Project> {
        try {
            return await dataAccess.client.$transaction(async (tx) => {
                const project = await tx.project.create({ data: { organizationId, name } });
                await environmentService.create(
                    organizationId,
                    project.id,
                    { name: "Production", type: "PRODUCTION", computeId },
                    tx,
                );
                return project;
            });
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
                throw new ServiceException("A Project with this name already exists.");
            }
            throw error;
        } finally {
            // The Member group lists every Project, so groups refresh with the Projects.
            liveChanges.publish({ topic: "organization", id: organizationId, kind: "projects" });
        }
    }

    /**
     * Removes a Project the New menu created for an App that could not be added, so a failed first App leaves nothing
     * behind. Only while it has neither Apps nor Stacks: nothing runs there, so its Production Environment's
     * deletion protection has nothing to protect.
     */
    async discardEmpty(organizationId: string, projectId: string): Promise<void> {
        try {
            await dataAccess.client.$transaction(async (tx) => {
                await tx.project.findFirstOrThrow({ where: { id: projectId, organizationId }, select: { id: true } });
                const [apps, stacks] = await Promise.all([
                    tx.app.count({ where: { projectId } }),
                    tx.stack.count({ where: { projectId } }),
                ]);
                if (apps + stacks > 0) throw new ServiceException("The Project has Apps; delete it from its menu.");
                await tx.project.delete({ where: { id: projectId } });
            });
        } finally {
            liveChanges.publish({ topic: "organization", id: organizationId, kind: "projects" });
        }
    }

    async rename(organizationId: string, projectId: string, name: string): Promise<Project> {
        try {
            return await dataAccess.client.project.update({ where: { id: projectId, organizationId }, data: { name } });
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
                throw new ServiceException("A Project with this name already exists.");
            }
            throw error;
        } finally {
            liveChanges.publish({ topic: "organization", id: organizationId, kind: "projects" });
        }
    }
}

const projectService = new ProjectService();
export default projectService;
