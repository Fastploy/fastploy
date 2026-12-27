import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import { keys } from "@/shared/api/keys";
import { rootDirectoryZodModel } from "@/shared/model/app-build-config.model";
import { AppExtendedZodModel } from "@/shared/model/app-extended.model";
import { backupPolicyRowZodModel } from "@/shared/model/backup-policy-row.model";
import { databaseSizeZodModel } from "@/shared/model/database-size.model";
import { EnvironmentModel, ProjectModel } from "@/shared/model/prisma.model";
import { stagedChangeZodModel } from "@/shared/model/staged-change.model";
import { zeeliVaultLinkViewZodModel } from "@/shared/model/zeeli-vault.model";

const computeOption = z.object({ id: z.string(), name: z.string() });

const projectDeletion = z.object({
    total: z.number().int(),
    deleted: z.number().int(),
    error: z.string().nullable(),
    stopped: z.boolean(),
});

/** What a Project's card draws of one of its Apps beside its live status. */
const projectCardApp = z.object({
    id: z.string(),
    environmentId: z.string(),
    /** For its logo, as the canvas draws it. */
    appType: z.string(),
    iconSource: z.string().nullable(),
    /** The Internet reaches it: it has a domain, or it is a public database. */
    public: z.boolean(),
    /** Its newest Deployment and who started it: a person's name, or null for a Deploy hook or a push without a pusher. */
    lastDeployment: z.object({ id: z.string(), triggeredBy: z.string().nullable() }).nullable(),
});

export type ProjectCardApp = z.infer<typeof projectCardApp>;

const projectSummary = ProjectModel.extend({
    deletionRequestedAt: z.date().nullable(),
    apps: z.array(projectCardApp),
    /**
     * The Project's canvas in miniature: the Environment the canvas opens on (Production, else the first) and the
     * connections between the Apps there that the person may read.
     */
    canvasPreview: z.object({
        environmentId: z.string().nullable(),
        connections: z.array(z.object({ source: z.string(), target: z.string() })),
    }),
    environments: z.array(EnvironmentModel),
    deletion: projectDeletion.nullable(),
    /** Whether deleting it loses data: it has Apps, and one of its Environments held data (Environment.deployedAt). */
    holdsData: z.boolean(),
});

export type ProjectSummary = z.infer<typeof projectSummary>;

export const githubRepositoryView = z.object({
    id: z.string(),
    name: z.string(),
    fullName: z.string(),
    private: z.boolean(),
    defaultBranch: z.string(),
    owner: z.string(),
});

export const githubInstallation = z.object({
    id: z.string(),
    installationId: z.string(),
    accountLogin: z.string(),
    accountType: z.string(),
    repositorySelection: z.string(),
    suspendedAt: z.date().nullable(),
    removedAt: z.date().nullable(),
});

const templateOption = z.object({
    name: z.string(),
    description: z.string(),
    iconName: z.string().nullish(),
    versions: z.array(
        z.object({ value: z.string(), label: z.string(), release: z.string(), recommended: z.boolean() }),
    ),
    size: databaseSizeZodModel,
    minimumVolumeSize: z.number().int(),
    stats: z.object({ deploys: z.number(), successRate: z.number() }).optional(),
});

const listProjects = defineContract({
    surface: "app",
    method: "GET",
    path: "/projects",
    summary: "The Projects the person may read, and the Computes a new one can run on",
    response: z.object({ projects: z.array(projectSummary), computes: z.array(computeOption) }),
    access: { kind: "signedIn" },
});

/** Read apart from the Projects' cards, whose Apps, connections and newest Deployments cost far more. */
const listProjectNames = defineContract({
    surface: "app",
    method: "GET",
    path: "/projects/names",
    summary:
        "The Projects the person may read by name, with their Environments, for a filter or a switcher, and the Computes a new one can run on",
    response: z.object({
        projects: z.array(
            z.object({
                id: z.string(),
                name: z.string(),
                environments: z.array(z.object({ id: z.string(), name: z.string(), computeId: z.string() })),
            }),
        ),
        computes: z.array(computeOption),
    }),
    access: { kind: "signedIn" },
});

/** Every Project's list and canvas: a change to one Project's Apps or Environments shows in both. */
export const projectsKey = () => keys.prefix(listProjects);

const projectParams = z.object({ projectId: z.string() });
const readProject = { kind: "resource", resource: "project", param: "projectId", level: "read" } as const;
const createApps = { kind: "resource", resource: "project", param: "projectId", level: "createApp" } as const;

const canvasStack = z.object({
    id: z.string(),
    name: z.string(),
    projectId: z.string(),
    environmentId: z.string(),
    sourceType: z.string(),
    configurationMode: z.string(),
    lifecycleStatus: z.string(),
    lifecycleError: z.string().nullable(),
    drafts: z.array(z.object({ status: z.string(), updatedAt: z.date() })),
    deployments: z.array(z.object({ status: z.string() })),
    members: z.array(z.object({ id: z.string(), appId: z.string() })),
});

export type ProjectStackSummary = z.infer<typeof canvasStack>;

const pendingAppChange = z.object({
    appId: z.string(),
    name: z.string(),
    changes: z.array(z.string()),
    isNew: z.boolean(),
    needsBuild: z.boolean().optional(),
    /** The App's own variables whose value the deploy changes. */
    variables: z.array(z.string()).optional(),
    /** Why the App can't deploy as it is, such as a reference to a database without a port or password. */
    problem: z.string().optional(),
});

export type PendingAppChange = z.infer<typeof pendingAppChange>;

/** An enabled backup schedule of a database on the canvas, with when its last Backup finished. */
const canvasBackup = backupPolicyRowZodModel
    .pick({
        kind: true,
        schedule: true,
        retentionMode: true,
        retentionCount: true,
        retentionDays: true,
        keepHourly: true,
        keepDaily: true,
        keepWeekly: true,
        keepMonthly: true,
        keepYearly: true,
    })
    .extend({ appId: z.string(), volumeId: z.string().nullable(), lastBackupAt: z.date().nullable() });

export type CanvasBackup = z.infer<typeof canvasBackup>;

const canvasEnvironment = EnvironmentModel.extend({
    compute: z.object({ id: z.string(), name: z.string(), status: z.string() }),
    appCount: z.number().int(),
});

export type CanvasEnvironment = z.infer<typeof canvasEnvironment>;

const getProjectCanvas = defineContract({
    surface: "app",
    method: "GET",
    path: "/projects/:projectId/canvas",
    summary:
        "One Environment of a Project as the canvas and its list show it: the Apps the person may read, their connections, Stacks and pending changes",
    params: projectParams,
    query: z.object({ environmentId: z.string().optional() }),
    response: z.object({
        project: z.object({ id: z.string(), name: z.string(), deletionRequested: z.boolean() }),
        /** Else Production, else the first; null when the Project has none. */
        environmentId: z.string().nullable(),
        environments: z.array(canvasEnvironment),
        apps: z.array(AppExtendedZodModel),
        connections: z.array(z.object({ source: z.string(), target: z.string() })),
        stacks: z.array(canvasStack),
        pendingChanges: z.array(pendingAppChange),
        /** The databases' enabled backup schedules; a database without one has no Backups. */
        backups: z.array(canvasBackup),
        githubInstallations: z.array(githubInstallation),
        /** For those who manage Environments. */
        zeeliVaultLink: zeeliVaultLinkViewZodModel.nullable(),
        computes: z.array(computeOption),
        templates: z.array(templateOption),
    }),
    access: readProject,
});

const projectChanged = () => [projectsKey()];

export const databaseServersZodModel = z.object({
    /** What Automatic takes now, null when no Server has room. */
    automaticId: z.string().nullable(),
    servers: z.array(
        z.object({
            id: z.string(),
            name: z.string(),
            /** It runs databases and no Apps. */
            dedicated: z.boolean(),
            freeCpuMillis: z.number(),
            freeMemoryBytes: z.number(),
            freeVolumeBytes: z.number(),
            /** Why it cannot take the database now, null when it can. */
            refusal: z.string().nullable(),
        }),
    ),
});
export type DatabaseServers = z.infer<typeof databaseServersZodModel>;

export const githubRepositorySelection = z.object({
    githubAppInstallationId: z.string().uuid(),
    githubRepositoryId: z.string().min(1),
    githubRepositoryOwner: z.string().min(1),
    githubRepositoryName: z.string().min(1),
});

/** Browsing reads any repository the installation reaches, so it takes the access that creates Apps there. */
const browsesRepositories = {
    kind: "inHandler",
    reason: "Creating Apps in the Project named, or creating Projects without one.",
} as const;

export const projectsContracts = {
    listProjects,
    listProjectNames,
    getProjectCanvas,
    listGitHubRepositories: defineContract({
        surface: "app",
        method: "GET",
        path: "/github/repositories",
        summary:
            "The repositories a GitHub App installation reaches, to add an App or a Stack to the Project named, or to a new Project",
        query: z.object({ installationId: z.string().uuid(), projectId: z.string().optional() }),
        response: z.array(githubRepositoryView),
        access: browsesRepositories,
    }),
    listGitHubBranches: defineContract({
        surface: "app",
        method: "GET",
        path: "/github/branches",
        summary: "A repository's branches, its default first, for the source of a new App or Stack",
        query: githubRepositorySelection.extend({ projectId: z.string().optional() }),
        response: z.array(z.string()),
        access: browsesRepositories,
    }),
    createApp: defineContract({
        surface: "app",
        method: "POST",
        path: "/projects/:projectId/apps",
        summary: "Create an empty App in an Environment of the Project",
        params: projectParams,
        body: z.object({ name: z.string().trim().min(1), environmentId: z.string().min(1) }),
        response: z.object({ id: z.string() }),
        access: createApps,
        invalidates: projectChanged,
    }),
    listDatabaseServers: defineContract({
        surface: "app",
        method: "GET",
        path: "/projects/:projectId/database-servers",
        summary:
            "The Servers a new database can be made on, Database Servers first, with what each has free, and the one Fastploy would choose now",
        params: projectParams,
        query: z.object({ environmentId: z.string().min(1), templateName: z.string().min(1) }),
        response: databaseServersZodModel,
        access: createApps,
    }),
    createAppsFromTemplate: defineContract({
        surface: "app",
        method: "POST",
        path: "/projects/:projectId/apps/from-template",
        summary:
            "Add a template's Apps with generated credentials, on the version and size chosen or its defaults, without deploying them; the last gets a public address",
        params: projectParams,
        body: z.object({
            environmentId: z.string().min(1),
            templateName: z.string().min(1),
            /** One of the template's versions by its value, such as "18" or "8.4"; without it, the recommended one. */
            version: z.string().trim().min(1).max(32).optional(),
            /** Without it, the template's own size. */
            size: databaseSizeZodModel.optional(),
            /** The Server a new database is made on; without it, Fastploy chooses one when it first deploys. */
            serverId: z.string().min(1).optional(),
        }),
        response: z.object({ appIds: z.array(z.string()), message: z.string() }),
        access: createApps,
        invalidates: projectChanged,
    }),
    createAppFromQuickSource: defineContract({
        surface: "app",
        method: "POST",
        path: "/projects/:projectId/apps/quick-source",
        summary: "Add an App from a GitHub repository, a container image or nothing yet, without deploying it",
        params: projectParams,
        body: z.object({
            environmentId: z.string().min(1),
            source: z.discriminatedUnion("kind", [
                z.object({
                    kind: z.literal("github"),
                    githubAppInstallationId: z.string().uuid(),
                    githubRepositoryId: z.string().regex(/^\d+$/),
                    /** Without it, the repository's default branch. */
                    gitBranch: z.string().trim().min(1).max(255).optional(),
                    rootDirectory: rootDirectoryZodModel,
                }),
                z.object({
                    kind: z.literal("image"),
                    containerImageSource: z.string().trim().min(1).max(512),
                    /** Without it, the best match pulls it. */
                    containerRegistryConnectionId: z.string().uuid().nullish(),
                    /** Without it, the first TCP port the image exposes, else none: the App gets no port and no domain. */
                    port: z.number().int().min(1).max(65_535).optional(),
                }),
                z.object({ kind: z.literal("empty") }),
            ]),
        }),
        response: z.object({ appId: z.string(), message: z.string() }),
        access: createApps,
        invalidates: projectChanged,
    }),
    renameApp: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/name",
        summary: "Rename an App",
        params: z.object({ appId: z.string() }),
        body: z.object({ name: z.string().trim().min(1) }),
        response: z.object({ id: z.string() }),
        access: { kind: "resource", resource: "app", param: "appId", level: "write" },
        invalidates: ({ params }) => [["app", "apps", params?.appId], projectsKey()],
    }),
    deleteApp: defineContract({
        surface: "app",
        method: "DELETE",
        path: "/apps/:appId",
        summary: "Delete an App and its data in the background",
        params: z.object({ appId: z.string() }),
        response: z.undefined(),
        access: { kind: "resource", resource: "app", param: "appId", level: "delete" },
        destructive: true,
        activity: {
            action: "app.delete",
            target: (input) => ({ type: "app", id: input.params?.appId ?? "" }),
            summary: (input) => `Deleted the App ${input.params?.appId ?? ""}`,
        },
        invalidates: ({ params }) => [["app", "apps", params?.appId], projectsKey()],
    }),
    listStagedChanges: defineContract({
        surface: "app",
        method: "GET",
        path: "/projects/:projectId/changes",
        summary: "What the deploy bar's Review lists per App: each change since the Deployment it runs",
        params: projectParams,
        query: z.object({ environmentId: z.string().min(1), appIds: z.array(z.string().min(1)).min(1).max(100) }),
        response: z.record(z.string(), z.array(stagedChangeZodModel)),
        // The handler checks each App named is one the person may change.
        access: readProject,
    }),
    deployProjectChanges: defineContract({
        surface: "app",
        method: "POST",
        path: "/projects/:projectId/changes/deploy",
        summary: "Deploy the pending changes of the Apps named, each of which the person must be able to change",
        params: projectParams,
        body: z.object({ environmentId: z.string().min(1), appIds: z.array(z.string().min(1)).min(1).max(100) }),
        response: z.array(
            z.object({
                appId: z.string().optional(),
                name: z.string(),
                deploymentId: z.string().optional(),
                error: z.string().optional(),
            }),
        ),
        access: readProject,
        invalidates: projectChanged,
    }),
    discardStagedChanges: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/changes/discard",
        summary: "Put back what the App's running Deployment has for the changes named, or all; answers what is left",
        params: z.object({ appId: z.string() }),
        body: z.object({ keys: z.array(z.string().min(1)).min(1).max(200).optional() }),
        response: z.array(stagedChangeZodModel),
        access: { kind: "resource", resource: "app", param: "appId", level: "write" },
        invalidates: ({ params }) => [["app", "apps", params?.appId], projectsKey()],
    }),
    createProject: defineContract({
        surface: "app",
        method: "POST",
        path: "/projects",
        summary:
            "Create an empty Project with its Production Environment, numbered when its name is taken; it runs on the Compute named, or the Organization's only one",
        body: z.object({ name: z.string().trim().min(1, "Name the Project."), computeId: z.string().optional() }),
        response: z.object({ id: z.string(), name: z.string(), environmentId: z.string() }),
        access: { kind: "organization", role: "admin" },
        invalidates: () => [projectsKey()],
    }),
    renameProject: defineContract({
        surface: "app",
        method: "POST",
        path: "/projects/rename",
        summary: "Rename a Project",
        body: z.object({ projectId: z.string().min(1), name: z.string().trim().min(1) }),
        response: z.object({ id: z.string() }),
        access: { kind: "organization", role: "admin" },
        invalidates: () => [projectsKey()],
    }),
    deleteProject: defineContract({
        surface: "app",
        method: "DELETE",
        path: "/projects/:projectId",
        summary: "Delete a Project: its Apps go in the background, then the Project",
        params: z.object({ projectId: z.string() }),
        query: z.object({ confirmationName: z.string().min(1) }),
        response: z.undefined(),
        access: { kind: "resource", resource: "project", param: "projectId", level: "delete" },
        destructive: true,
        activity: {
            action: "project.delete",
            target: (input) => ({ type: "project", id: input.params?.projectId ?? "" }),
            summary: (input) => `Deleted the Project ${String(input.query?.confirmationName)}`,
        },
        invalidates: () => [projectsKey()],
    }),
};
