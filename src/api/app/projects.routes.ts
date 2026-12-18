import type * as z from "zod";
import { bind } from "@/api/bind";
import appService from "@/server/apps/app.service";
import appDeletionService from "@/server/apps/app-deletion.service";
import appTemplateService from "@/server/apps/app-template.service";
import { checkDatabaseSize, withVersion } from "@/server/apps/app-template.utils";
import { appForViewer } from "@/server/apps/app-view.utils";
import stagedChangesService from "@/server/apps/staged-changes.service";
import templateStatsService from "@/server/apps/template-stats.service";
import backupPolicyService from "@/server/backups/backup-policy.service";
import computeService from "@/server/compute/compute.service";
import githubAppService, { type GitHubRepositorySelection } from "@/server/connections/github-app.service";
import zeeliVaultLinkService from "@/server/connections/zeeli-vault-link.service";
import { originOf } from "@/server/deployments/deployment-origin.utils";
import imagePullService from "@/server/deployments/image-pull.service";
import projectDeploymentService from "@/server/deployments/project-deployment.service";
import appDomainService from "@/server/domains/app-domain.service";
import environmentService from "@/server/projects/environment.service";
import projectService from "@/server/projects/project.service";
import projectConnectionsService from "@/server/projects/project-connections.service";
import { projectDeletionProgress, projectHoldsData } from "@/server/projects/project-deletion.utils";
import type { AppConnection } from "@/server/projects/project-network-dependencies.utils";
import { exposedPort, looksLikeWebService } from "@/server/projects/quick-source.utils";
import stackService from "@/server/stacks/stack.service";
import {
    ensureCreateAppInProject,
    ensureOrgAdmin,
    ensureWriteApp,
    type RequesterIdentity,
} from "@/server/utils/shared-authorization.utils";
import { projectsContracts } from "@/shared/contracts/app/projects";
import { normalizeRootDirectory } from "@/shared/model/app-build-config.model";
import { toComputeOption } from "@/shared/model/compute-management.model";
import type { ProjectExtendedModel } from "@/shared/model/project-extended.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import type { UserSession } from "@/shared/model/sim-session.model";
import { allTemplates, templateOptions } from "@/shared/templates/all.templates";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import { imageName } from "@/shared/utils/image-reference.utils";
import { UserGroupUtils } from "@/shared/utils/role.utils";

const listFormat = new Intl.ListFormat("en");

/** The App exists either way; a hostname that cannot be added is logged. */
async function givePublicAddress(organizationId: string, appId: string) {
    await appDomainService.assignGeneratedDomain(organizationId, appId).catch((error: unknown) => {
        console.warn(`[Routes] No public address for new App ${appId}:`, error);
    });
}

async function requireEnvironmentInProject(organizationId: string, projectId: string, environmentId: string) {
    const environments = await environmentService.getAllForProject(organizationId, projectId);
    if (!environments.some(({ id }) => id === environmentId)) throw new ServiceException("Environment not found.");
}

async function dockerfilePort(
    organizationId: string,
    selection: GitHubRepositorySelection,
    branch: string,
    rootDirectory: string | null,
) {
    const path = rootDirectory ? `${rootDirectory}/Dockerfile` : "Dockerfile";
    const dockerfile = await githubAppService
        .readRepositoryFile(organizationId, selection, branch, path)
        .catch(() => undefined);
    return dockerfile && exposedPort(dockerfile.content);
}

/** Why an App's deploy didn't start, in words for the person; anything unexpected is logged. */
function deployProblem(appId: string, error: unknown) {
    if (error instanceof ServiceException) return error.message;
    console.warn(`[Routes] The deploy of new App ${appId} didn't start:`, error);
    return "Deploy it from its Deployments.";
}

/** The Apps exist either way, so each deploys on its own and one that cannot start only says why. */
async function added(session: UserSession, apps: { id: string; name: string }[], label: string, deploy: boolean) {
    if (!deploy) return `${label} added`;
    const origin = await originOf({ type: "session", session }, "deploy");
    const failed: { name: string; reason: string }[] = [];
    for (const { id, name } of apps) {
        try {
            await appService.requestDeploy(id, false, undefined, undefined, origin);
        } catch (error) {
            failed.push({ name, reason: deployProblem(id, error) });
        }
    }
    if (failed.length === 0) return `${label} added and deploying`;
    const reasons = [...new Set(failed.map(({ reason }) => reason))].join(" ");
    if (apps.length === 1) return `${label} added, but its deploy didn't start: ${reasons}`;
    const names = listFormat.format(failed.map(({ name }) => name));
    return `${label} added, but the deploy of ${names} didn't start: ${reasons}`;
}

type QuickSource = z.output<typeof projectsContracts.createAppFromQuickSource.body>["source"];
type Base = { projectId: string; environmentId: string };

async function createGitHubApp(session: UserSession, base: Base, source: Extract<QuickSource, { kind: "github" }>) {
    const repository = (
        await githubAppService.listRepositories(session.organizationId, source.githubAppInstallationId)
    ).find(({ id }) => id === source.githubRepositoryId);
    if (!repository) throw new ServiceException("Fastploy lost access to this repository. Re-share it on GitHub.");
    const selection = {
        githubAppInstallationId: source.githubAppInstallationId,
        githubRepositoryId: repository.id,
        githubRepositoryOwner: repository.owner,
        githubRepositoryName: repository.name,
    };
    const branch = source.gitBranch ?? repository.defaultBranch;
    if (
        branch !== repository.defaultBranch &&
        !(await githubAppService.listBranches(session.organizationId, selection)).includes(branch)
    )
        throw new ServiceException(`${repository.name} has no branch ${branch}. Choose one of its branches.`);
    const rootDirectory = normalizeRootDirectory(source.rootDirectory);
    const port = await dockerfilePort(session.organizationId, selection, branch, rootDirectory);
    const app = await appService.save(
        {
            ...base,
            ...selection,
            name: repository.name,
            sourceType: "GITHUB",
            buildMethod: "AUTOMATIC",
            gitBranch: branch,
            rootDirectory,
            gitUrl: `https://github.com/${repository.owner}/${repository.name}.git`,
        },
        port === undefined,
    );
    if (port !== undefined) await appService.savePort({ appId: app.id, port });
    await givePublicAddress(session.organizationId, app.id);
    return {
        appId: app.id,
        message: await added(session, [{ id: app.id, name: repository.name }], repository.name, source.deploy),
    };
}

/** A database, cache or queue such as `redis:7` gets no public address, and an image exposing no port gets no port. */
async function createImageApp(session: UserSession, base: Base, source: Extract<QuickSource, { kind: "image" }>) {
    const { organizationId } = session;
    const { containerImageSource } = source;
    const containerRegistryConnectionId = source.containerRegistryConnectionId ?? null;
    const exposed = source.port
        ? [source.port]
        : (await imagePullService.inspect(organizationId, containerImageSource, containerRegistryConnectionId)).ports;
    const app = await appService.save(
        {
            ...base,
            name: imageName(containerImageSource),
            sourceType: "CONTAINER",
            containerImageSource,
            containerRegistryConnectionId,
        },
        false,
    );
    const [port] = exposed;
    if (port !== undefined) await appService.savePort({ appId: app.id, port });
    if (looksLikeWebService(exposed)) await givePublicAddress(organizationId, app.id);
    return { appId: app.id, message: await added(session, [{ id: app.id, name: app.name }], app.name, source.deploy) };
}

/** Browsing a repository for a Project takes creating Apps there; for a new Project, creating Projects. */
async function ensureBrowsesRepositories(identity: RequesterIdentity, projectId: string | undefined) {
    if (projectId) await ensureCreateAppInProject(identity, projectId);
    else ensureOrgAdmin(identity);
}

/** The Compute named, or the Organization's only one, so one Compute never has to be chosen. */
async function computeForNewProject(organizationId: string, computeId: string | undefined) {
    if (computeId) {
        const compute = await computeService.getByIdForOrganization(organizationId, computeId);
        if (!compute) throw new ServiceException("Compute not found.");
        return compute.id;
    }
    const [only, ...others] = await computeService.getAllForOrganization(organizationId);
    if (!only) throw new ServiceException("Connect a Compute before creating a Project.");
    if (others.length > 0) throw new ServiceException("Choose the Compute the Project runs on.");
    return only.id;
}

/** The Environment a Project's canvas opens on: Production, else the first. */
function openingEnvironment<T extends { type: string }>(environments: T[]): T | undefined {
    return environments.find(({ type }) => type === "PRODUCTION") ?? environments[0];
}

/** The connections whose two Apps are among those shown, as the canvas draws them. */
function between(shown: ReadonlySet<string>, connections: AppConnection[] = []) {
    return connections
        .filter(({ source, target }) => shown.has(source) && shown.has(target))
        .map(({ source, target }) => ({ source, target }));
}

/**
 * Each readable Project with the Apps of it the person may read, as its card draws them, and the connections its
 * canvas preview draws between those in the Environment the canvas opens on.
 */
async function listProjectCards(session: UserSession, projects: ProjectExtendedModel[]) {
    const readable = projects
        .filter((project) => UserGroupUtils.sessionHasReadAccessToProject(session, project.id))
        .map((project) => ({
            project,
            apps: project.apps.filter((app) => UserGroupUtils.sessionHasReadAccessForApp(session, app.id)),
        }));
    const openingIds = new Map(
        readable.map(({ project }) => [project.id, openingEnvironment(project.environments)?.id]),
    );
    const previewAppIds = new Set(
        readable.flatMap(({ project, apps }) =>
            apps.filter((app) => app.environmentId === openingIds.get(project.id)).map(({ id }) => id),
        ),
    );
    const [facts, connections] = await Promise.all([
        projectService.getCardFacts(
            session.organizationId,
            readable.flatMap(({ apps }) => apps.map(({ id }) => id)),
        ),
        projectConnectionsService.forEnvironments(session.organizationId, [
            ...new Set([...openingIds.values()].filter((id) => id !== undefined)),
        ]),
    ]);
    return readable.map(({ project, apps }) => {
        const environmentId = openingIds.get(project.id) ?? null;
        const shown = new Set(apps.filter((app) => previewAppIds.has(app.id) && facts.has(app.id)).map(({ id }) => id));
        return {
            ...project,
            apps: apps.flatMap(({ id, environmentId: appEnvironment }) => {
                const drawn = facts.get(id);
                return drawn ? [{ id, environmentId: appEnvironment, ...drawn }] : [];
            }),
            canvasPreview: {
                environmentId,
                connections: between(shown, environmentId ? connections.get(environmentId) : undefined),
            },
            deletion: projectDeletionProgress(project),
            holdsData: projectHoldsData(project),
        };
    });
}

async function readCanvas(session: UserSession, project: { id: string; name: string }, environmentId?: string) {
    const { organizationId } = session;
    const [apps, environments, computes, githubInstallations] = await Promise.all([
        appService.getAllAppsByProjectID(project.id),
        environmentService.getAllForProject(organizationId, project.id),
        computeService.getAllForOrganization(organizationId),
        githubAppService.getInstallations(organizationId),
    ]);
    const selected = environments.find(({ id }) => id === environmentId) ?? openingEnvironment(environments);
    const readable = apps
        .filter(
            (app) => app.environmentId === selected?.id && UserGroupUtils.sessionHasReadAccessForApp(session, app.id),
        )
        .map((app) => appForViewer(session, app));
    const ids = readable.map(({ id }) => id);
    const writable = ids.filter((id) => UserGroupUtils.sessionHasWriteAccessForApp(session, id));
    const databases = readable.filter(({ appType }) => appType !== "APP").map(({ id }) => id);
    const [stacks, zeeliVaultLink, pendingChanges, connections, templates, backups] = selected
        ? await Promise.all([
              stackService.getAllForProject(organizationId, project.id, selected.id),
              UserGroupUtils.isAdmin(session) ? zeeliVaultLinkService.getView(organizationId, selected.id) : null,
              projectDeploymentService.getPending(organizationId, selected.id, writable),
              projectConnectionsService.forEnvironments(organizationId, [selected.id]),
              templateStatsService.withStats(templateOptions),
              backupPolicyService.getLastBackups(organizationId, databases),
          ])
        : [[], null, [], new Map<string, AppConnection[]>(), [], []];
    return {
        environmentId: selected?.id ?? null,
        environments: environments.map((environment) => ({
            ...environment,
            appCount: apps.filter((app) => app.environmentId === environment.id).length,
        })),
        apps: readable,
        connections: between(new Set(ids), selected ? connections.get(selected.id) : undefined),
        stacks,
        pendingChanges,
        backups,
        githubInstallations,
        zeeliVaultLink,
        computes: computes.map(toComputeOption),
        templates,
    };
}

export const projectsRoutes = [
    bind(projectsContracts.listProjects, async ({ identity: { session } }) => {
        const [projects, computes] = await Promise.all([
            projectService.getAll(session.organizationId),
            computeService.getAllForOrganization(session.organizationId),
        ]);
        return { projects: await listProjectCards(session, projects), computes: computes.map(toComputeOption) };
    }),
    bind(projectsContracts.getNewProjectMenu, async ({ identity: { session } }) => {
        const [githubInstallations, templates] = await Promise.all([
            githubAppService.getInstallations(session.organizationId),
            templateStatsService.withStats(templateOptions),
        ]);
        return { githubInstallations, templates };
    }),
    bind(projectsContracts.getProjectCanvas, async ({ identity: { session }, resolved: { project }, query }) => ({
        project: { id: project.id, name: project.name, deletionRequested: project.deletionRequestedAt !== null },
        ...(await readCanvas(session, project, query.environmentId)),
    })),
    bind(projectsContracts.listGitHubRepositories, async ({ identity, query }) => {
        await ensureBrowsesRepositories(identity, query.projectId);
        return githubAppService.listRepositories(identity.session.organizationId, query.installationId);
    }),
    bind(projectsContracts.listGitHubBranches, async ({ identity, query: { projectId, ...selection } }) => {
        await ensureBrowsesRepositories(identity, projectId);
        return githubAppService.listBranches(identity.session.organizationId, selection);
    }),

    bind(projectsContracts.createApp, async ({ identity: { session }, params, body }) => {
        await requireEnvironmentInProject(session.organizationId, params.projectId, body.environmentId);
        const { id } = await appService.save({
            name: body.name,
            projectId: params.projectId,
            environmentId: body.environmentId,
        });
        return { id };
    }),
    bind(projectsContracts.createAppsFromTemplate, async ({ identity: { session }, params, body }) => {
        await requireEnvironmentInProject(session.organizationId, params.projectId, body.environmentId);
        const template = allTemplates.find(({ name }) => name === body.templateName);
        if (!template) throw new ServiceException("That template no longer exists.");
        const appIds = await appTemplateService.createAppFromTemplate(
            params.projectId,
            body.environmentId,
            withVersion(structuredClone(template), body.version),
            { size: body.size && checkDatabaseSize(template, body.size) },
        );
        await backupPolicyService.backUpNewApps(session.organizationId, appIds);
        // Only the last App, the one people open, gets a public address: the ones before it are what it needs.
        const last = appIds.at(-1);
        if (last) await givePublicAddress(session.organizationId, last);
        const names = template.templates.map(({ appModel }) => appModel.name);
        const apps = appIds.map((id, index) => ({ id, name: names[index] ?? id }));
        return { appIds, message: await added(session, apps, listFormat.format(names), body.deploy) };
    }),
    bind(projectsContracts.createAppFromQuickSource, async ({ identity: { session }, params, body }) => {
        await requireEnvironmentInProject(session.organizationId, params.projectId, body.environmentId);
        const base = { projectId: params.projectId, environmentId: body.environmentId };
        const { source } = body;
        if (source.kind === "github") return createGitHubApp(session, base, source);
        if (source.kind === "image") return createImageApp(session, base, source);
        const app = await appService.save({ ...base, name: "New App" });
        return { appId: app.id, message: "App added" };
    }),
    bind(projectsContracts.renameApp, async ({ resolved: { app }, body }) => {
        const { id } = await appService.save({
            id: app.id,
            name: body.name,
            projectId: app.projectId,
            environmentId: app.environmentId,
        });
        return { id };
    }),
    bind(projectsContracts.deleteApp, async ({ resolved: { app } }) => {
        await appDeletionService.deleteById(app.id);
        return undefined;
    }),
    bind(projectsContracts.listStagedChanges, async ({ identity, query }) => {
        await mapConcurrent(query.appIds, 8, (appId) => ensureWriteApp(identity, appId));
        return stagedChangesService.list(identity.session.organizationId, query.environmentId, query.appIds);
    }),
    bind(projectsContracts.deployProjectChanges, async ({ identity, params, body }) => {
        await mapConcurrent(body.appIds, 8, (appId) => ensureWriteApp(identity, appId));
        const origin = await originOf(identity, "deploy");
        return projectDeploymentService.deploy(
            identity.session.organizationId,
            params.projectId,
            body.environmentId,
            body.appIds,
            origin,
        );
    }),
    bind(projectsContracts.discardStagedChanges, ({ identity: { session }, resolved: { app }, body }) =>
        stagedChangesService.discard(session.organizationId, app.id, body.keys),
    ),
    bind(projectsContracts.createProject, async ({ identity: { session }, body }) => {
        const computeId = await computeForNewProject(session.organizationId, body.computeId);
        const name = await projectService.unusedName(session.organizationId, body.name);
        const project = await projectService.create(session.organizationId, computeId, name);
        const [production] = await environmentService.getAllForProject(session.organizationId, project.id);
        if (!production) throw new ServiceException("The Project has no Environment.");
        return { id: project.id, name: project.name, environmentId: production.id };
    }),
    bind(projectsContracts.discardNewProject, async ({ identity: { session }, body }) => {
        await projectService.discardEmpty(session.organizationId, body.projectId);
        return undefined;
    }),
    bind(projectsContracts.renameProject, async ({ identity: { session }, body }) => {
        await projectService.getById(session.organizationId, body.projectId);
        await projectService.rename(session.organizationId, body.projectId, body.name);
        return { id: body.projectId };
    }),
    bind(projectsContracts.deleteProject, async ({ identity: { session }, params, query }) => {
        await projectService.deleteById(
            session.organizationId,
            params.projectId,
            query.confirmationName,
            query.withoutLastBackup,
        );
        return undefined;
    }),
];
