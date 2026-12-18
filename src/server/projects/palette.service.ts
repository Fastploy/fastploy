import type { UserSession } from "@/shared/model/sim-session.model";
import { isDeleting } from "@/shared/status/registry";
import { isConfiguredSource } from "@/shared/utils/git-source.utils";
import { UserGroupUtils } from "@/shared/utils/role.utils";
import dataAccess from "../adapters/db.client";
import appService from "../apps/app.service";
import projectService from "./project.service";

const MATCHES = 10;
/** A commit search needs this much of a SHA, so a short word is not read as one. */
const SHORTEST_SHA = 4;

const contains = (query: string) => ({ contains: query, mode: "insensitive" as const });

/**
 * Without a search: Projects, Apps and Stacks, which the palette keeps while open. With one: the matching App domains, commits
 * and, for admins, Domains, so typing does not resend every Project and App. Nothing they may not open is listed.
 */
class PaletteService {
    async search(session: UserSession, query = "") {
        const [projects, apps] = await Promise.all([
            projectService.getAll(session.organizationId),
            appService.getAllForOrganization(session.organizationId),
        ]);
        const readableProjects = projects.filter((project) =>
            UserGroupUtils.sessionHasReadAccessToProject(session, project.id),
        );
        const projectNames = new Map(readableProjects.map((project) => [project.id, project.name]));
        const readableApps = apps.filter(
            (app) => projectNames.has(app.projectId) && UserGroupUtils.sessionHasReadAccessForApp(session, app.id),
        );
        if (query) return this.matches(session, readableApps, query);
        const stacks = await this.stacks(session.organizationId, [...projectNames.keys()]);
        return {
            projects: readableProjects.map(({ id, name }) => ({ id, name })),
            apps: readableApps.map((app) => ({
                id: app.id,
                name: app.name,
                projectId: app.projectId,
                projectName: projectNames.get(app.projectId) ?? "",
                environmentId: app.environmentId,
                environmentName: app.environment.name,
                sourceType: app.sourceType,
                sourceConfigured: isConfiguredSource(app),
                deleting: isDeleting(app),
            })),
            stacks: stacks.map(({ environment, configurationMode, sourcePath, ...stack }) => ({
                ...stack,
                projectName: projectNames.get(stack.projectId) ?? "",
                environmentName: environment.name,
                imported: configurationMode === "IMPORTED",
                path: sourcePath,
            })),
            appDomains: [],
            commits: [],
            domains: [],
        };
    }

    private async matches(
        session: UserSession,
        apps: { id: string; name: string; projectId: string; environmentId: string }[],
        query: string,
    ) {
        const appIds = apps.map(({ id }) => id);
        const refs = new Map(
            apps.map((app) => [
                app.id,
                { appId: app.id, appName: app.name, projectId: app.projectId, environmentId: app.environmentId },
            ]),
        );
        // Every match is one of these Apps: the queries look only at their IDs.
        const refOf = (appId: string) => refs.get(appId) ?? { appId, appName: "", projectId: "", environmentId: "" };
        const [appDomains, commits, domains] = await Promise.all([
            this.appDomains(appIds, query),
            this.commits(appIds, query),
            this.domains(session, query),
        ]);
        return {
            projects: [],
            apps: [],
            stacks: [],
            appDomains: appDomains.map(({ hostname, appId }) => ({ ...refOf(appId), hostname })),
            commits: commits.map(({ id, gitCommitHash, gitCommitMessage, appId }) => ({
                ...refOf(appId),
                sha: gitCommitHash ?? "",
                message: gitCommitMessage,
                deploymentId: id,
            })),
            domains,
        };
    }

    /** A Stack being deleted is on its way out, so it is not a place to go. */
    private stacks(organizationId: string, projectIds: string[]) {
        return dataAccess.client.stack.findMany({
            where: { organizationId, projectId: { in: projectIds }, lifecycleStatus: { not: "DELETING" } },
            select: {
                id: true,
                name: true,
                projectId: true,
                environmentId: true,
                environment: { select: { name: true } },
                configurationMode: true,
                sourcePath: true,
            },
            orderBy: { name: "asc" },
        });
    }

    private appDomains(appIds: string[], query: string) {
        return dataAccess.client.appDomain.findMany({
            where: { appId: { in: appIds }, hostname: contains(query) },
            select: { hostname: true, appId: true },
            // A hostname with several paths to one App is one place to go.
            distinct: ["hostname", "appId"],
            orderBy: [{ hostname: "asc" }, { appId: "asc" }],
            take: MATCHES,
        });
    }

    private commits(appIds: string[], query: string) {
        if (query.length < SHORTEST_SHA || !/^[0-9a-f]+$/i.test(query)) return Promise.resolve([]);
        return dataAccess.client.appDeployment.findMany({
            where: { appId: { in: appIds }, gitCommitHash: { startsWith: query.toLowerCase() } },
            select: { id: true, gitCommitHash: true, gitCommitMessage: true, appId: true },
            // The first of each App and commit is its newest Deployment.
            distinct: ["appId", "gitCommitHash"],
            orderBy: [{ appId: "asc" }, { gitCommitHash: "asc" }, { sequence: "desc" }],
            take: MATCHES,
        });
    }

    private domains(session: UserSession, query: string) {
        if (!UserGroupUtils.isAdmin(session)) return Promise.resolve([]);
        return dataAccess.client.domain.findMany({
            where: { organizationId: session.organizationId, name: contains(query) },
            select: { id: true, name: true },
            orderBy: { name: "asc" },
            take: MATCHES,
        });
    }
}

const paletteService = new PaletteService();
export default paletteService;
