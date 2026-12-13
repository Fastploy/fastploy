import * as z from "zod";
import { type ActivitySpec, defineContract } from "@/shared/api/contract";
import { publicStackServicesZodModel, saveStackDraftZodModel, stackAnalysisZodModel } from "@/shared/model/stack.model";
import { projectsKey } from "./projects";

const projectParams = z.object({ projectId: z.string() });
const stackParams = z.object({ stackId: z.string().uuid() });
/** Browsing repositories reads any file the installation reaches, so it takes the access that creates Apps. */
const createsApps = { kind: "resource", resource: "project", param: "projectId", level: "createApp" } as const;
const writeStack = { kind: "resource", resource: "stack", param: "stackId", level: "write" } as const;
const deployStack = { kind: "resource", resource: "stack", param: "stackId", level: "deploy" } as const;

const repositorySelection = z.object({
    githubAppInstallationId: z.string().uuid(),
    githubRepositoryId: z.string().min(1),
    githubRepositoryOwner: z.string().min(1),
    githubRepositoryName: z.string().min(1),
});

/** A Stack's lifecycle runs in the background: the Stack page and the canvas read it again as it moves. */
const stackChanged = (stackId: string | undefined) => [["app", "stacks", stackId], projectsKey()];

const onStack = (action: string, summary: (query: Record<string, unknown>) => string): ActivitySpec => ({
    action,
    target: (input) => ({ type: "stack", id: input.params?.stackId ?? "" }),
    summary: (input) => summary(input.query ?? {}),
});

const sourcePath = (segment: string) => `/projects/:projectId/stack-sources/${segment}` as const;

export const stacksContracts = {
    listStackBranches: defineContract({
        surface: "app",
        method: "GET",
        path: sourcePath("branches"),
        summary: "A repository's branches, its default first, for the source of a new App or Stack",
        params: projectParams,
        query: repositorySelection,
        response: z.array(z.string()),
        access: createsApps,
    }),
    findStackComposeFiles: defineContract({
        surface: "app",
        method: "GET",
        path: sourcePath("compose-files"),
        summary: "The Compose files on a branch of a repository",
        params: projectParams,
        query: repositorySelection.extend({ branch: z.string().min(1) }),
        response: z.array(z.string()),
        access: createsApps,
    }),
    readStackComposeFile: defineContract({
        surface: "app",
        method: "GET",
        path: sourcePath("compose-file"),
        summary: "One Compose file of a branch, with the commit it was read at",
        params: projectParams,
        query: repositorySelection.extend({ branch: z.string().min(1), path: z.string().min(1) }),
        response: z.object({ content: z.string(), blobSha: z.string(), commitSha: z.string(), path: z.string() }),
        access: createsApps,
    }),
    analyzeStackDraft: defineContract({
        surface: "app",
        method: "POST",
        path: "/projects/:projectId/stacks/analyze",
        summary: "Check a Compose file and its variables before importing them; nothing is saved",
        params: projectParams,
        body: z.object({ name: z.string().min(1), sourceYaml: z.string(), envFile: z.string() }),
        maxBodyBytes: 1024 * 1024,
        response: stackAnalysisZodModel,
        access: createsApps,
    }),
    importCompose: defineContract({
        surface: "app",
        method: "POST",
        path: "/projects/:projectId/stacks/import-compose",
        summary:
            "Import a Compose file as a Stack of Apps; the services named get a generated domain, and notes say which could not",
        params: projectParams,
        body: z.object({
            draft: saveStackDraftZodModel.omit({ projectId: true }),
            importId: z.string().uuid(),
            publicServices: publicStackServicesZodModel.default([]),
        }),
        maxBodyBytes: 1024 * 1024,
        response: z.object({ stackId: z.string(), appIds: z.array(z.string()), notes: z.array(z.string()) }),
        access: createsApps,
        invalidates: () => [projectsKey()],
    }),
    linkFileStack: defineContract({
        surface: "app",
        method: "POST",
        path: "/projects/:projectId/stacks/link-file",
        summary: "Link an Environment to a fastploy.yaml in a GitHub repository and plan it, without applying",
        params: projectParams,
        body: repositorySelection.extend({
            environmentId: z.string().min(1),
            gitBranch: z.string().min(1),
            sourcePath: z.string().trim().max(256).optional(),
            autoDeploy: z.boolean().optional(),
        }),
        response: z.object({ stackId: z.string() }),
        access: createsApps,
        invalidates: () => [projectsKey()],
    }),
    deployStack: defineContract({
        surface: "app",
        method: "POST",
        path: "/stacks/:stackId/deploy",
        summary: "Deploy a Compose Stack's Apps together, in dependency order",
        params: stackParams,
        response: z.undefined(),
        access: deployStack,
        invalidates: ({ params }) => stackChanged(params?.stackId),
    }),
    retryStackDeployment: defineContract({
        surface: "app",
        method: "POST",
        path: "/stack-deployments/:deploymentId/retry",
        summary: "Retry a Stack Deployment that failed",
        params: z.object({ deploymentId: z.string().uuid() }),
        response: z.undefined(),
        access: { kind: "resource", resource: "stackDeployment", param: "deploymentId", level: "deploy" },
        invalidates: () => [["app", "stacks"], projectsKey()],
    }),
    planStack: defineContract({
        surface: "app",
        method: "POST",
        path: "/stacks/:stackId/plan",
        summary: "Plan the Environment's fastploy.yaml as it is on the linked branch now",
        params: stackParams,
        response: z.undefined(),
        access: deployStack,
        invalidates: ({ params }) => stackChanged(params?.stackId),
    }),
    applyStackPlan: defineContract({
        surface: "app",
        method: "POST",
        path: "/plans/:planId/apply",
        summary: "Apply a reviewed plan and deploy what changed; deleteOrphans names removed services to delete",
        params: z.object({ planId: z.string().uuid() }),
        body: z.object({ deleteOrphans: z.array(z.string()).max(50).default([]) }),
        response: z.object({ waitingForSecrets: z.boolean() }),
        access: { kind: "resource", resource: "plan", param: "planId", level: "deploy" },
        destructive: true,
        activity: {
            action: "stack.plan.apply",
            target: (input) => ({ type: "plan", id: input.params?.planId ?? "" }),
            summary: (input) => {
                const deleted = (input.body as { deleteOrphans?: string[] } | undefined)?.deleteOrphans ?? [];
                return deleted.length ? `Applied a plan, deleting ${deleted.join(", ")}` : "Applied a plan";
            },
        },
        invalidates: () => [["app", "stacks"], projectsKey()],
    }),
    requestStackSecrets: defineContract({
        surface: "app",
        method: "POST",
        path: "/stacks/:stackId/secrets-request",
        summary: "Ask for the secrets fastploy.yaml lists but no one has set, for one service of the Stack",
        params: stackParams,
        body: z.object({ appId: z.string().min(1), names: z.array(z.string()).min(1).max(50) }),
        response: z.object({ id: z.string() }),
        access: writeStack,
    }),
    setStackDeployMode: defineContract({
        surface: "app",
        method: "POST",
        path: "/stacks/:stackId/deploy-mode",
        summary: "Automatic: a push applies safe plans. Manual: pushes only plan",
        params: stackParams,
        body: z.object({ automatic: z.boolean() }),
        response: z.undefined(),
        access: writeStack,
        invalidates: ({ params }) => stackChanged(params?.stackId),
    }),
    setStackPreviews: defineContract({
        surface: "app",
        method: "POST",
        path: "/stacks/:stackId/previews",
        summary: "Give each pull request into the branch an Environment Preview; off deletes the open ones",
        params: stackParams,
        body: z.object({ enabled: z.boolean() }),
        response: z.undefined(),
        access: writeStack,
        invalidates: ({ params }) => stackChanged(params?.stackId),
    }),
    unlinkStack: defineContract({
        surface: "app",
        method: "POST",
        path: "/stacks/:stackId/unlink",
        summary: "Stop following fastploy.yaml; the Apps stay and become editable in the dashboard",
        params: stackParams,
        response: z.undefined(),
        access: writeStack,
        invalidates: ({ params }) => stackChanged(params?.stackId),
    }),
    stopStack: defineContract({
        surface: "app",
        method: "POST",
        path: "/stacks/:stackId/stop",
        summary: "Stop every App of the Stack, keeping their configuration and data",
        params: stackParams,
        response: z.undefined(),
        access: writeStack,
        destructive: true,
        activity: onStack("stack.stop", () => "Stopped the Stack"),
        invalidates: ({ params }) => stackChanged(params?.stackId),
    }),
    startStack: defineContract({
        surface: "app",
        method: "POST",
        path: "/stacks/:stackId/start",
        summary: "Start a stopped Stack's Apps",
        params: stackParams,
        response: z.undefined(),
        access: writeStack,
        invalidates: ({ params }) => stackChanged(params?.stackId),
    }),
    restartStack: defineContract({
        surface: "app",
        method: "POST",
        path: "/stacks/:stackId/restart",
        summary: "Restart every App of the Stack in order, without rebuilding",
        params: stackParams,
        response: z.undefined(),
        access: writeStack,
        invalidates: ({ params }) => stackChanged(params?.stackId),
    }),
    deleteStack: defineContract({
        surface: "app",
        method: "DELETE",
        path: "/stacks/:stackId",
        summary: "Delete a Stack with its Apps and their data, confirmed by its name",
        params: stackParams,
        query: z.object({ confirmationName: z.string().min(1) }),
        response: z.undefined(),
        access: { kind: "resource", resource: "stack", param: "stackId", level: "delete" },
        destructive: true,
        activity: onStack("stack.delete", (query) => `Deleted the Stack ${String(query.confirmationName)}`),
        invalidates: ({ params }) => stackChanged(params?.stackId),
    }),
};
