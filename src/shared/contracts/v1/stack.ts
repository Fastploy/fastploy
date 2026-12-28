import * as z from "zod";
import { defineContract, POLLED_RATE_LIMIT } from "@/shared/api/contract";
import { filePlanZodModel } from "@/shared/model/fastploy-plan.model";
import { fileProposalZodModel } from "@/shared/model/file-proposal.model";
import {
    applyRequestZodModel,
    applyResultZodModel,
    fileStackSummaryZodModel,
    linkFileStackZodModel,
    planPreviewZodModel,
    planRequestZodModel,
    stackDeploymentStatusZodModel,
    stackPreviewsZodModel,
    stackSecretZodModel,
    stackSettingsZodModel,
} from "@/shared/model/stack-api.model";

const stackParams = z.object({ stackId: z.string().uuid() });
const appParams = z.object({ appId: z.string() });
const fieldsZodModel = z
    .array(z.string().min(1).max(200))
    .min(1)
    .max(100)
    .describe("Managed fields as the App's file membership names them, such as replicas, cpuLimit or env.API_URL");

/**
 * Applying a plan creates and changes Apps. For a person `deploy` and `write` both mean creating Apps in the Stack's
 * Project; a REST API key needs the DEPLOY or the FULL role in the Environment.
 */
const stackAccess = (level: "read" | "deploy" | "write") =>
    ({ kind: "resource", resource: "stack", param: "stackId", level }) as const;
/** A stored plan is read and applied with the access its Stack takes for that. */
const planAccess = (level: "read" | "deploy") =>
    ({ kind: "resource", resource: "plan", param: "planId", level }) as const;
const writeApp = { kind: "resource", resource: "app", param: "appId", level: "write" } as const;
const readEnvironment = { kind: "resource", resource: "environment", param: "environmentId", level: "read" } as const;

export const stackContracts = {
    getRepository: defineContract({
        surface: "v1",
        method: "GET",
        path: "/repository",
        summary:
            "Whether an Environment can follow a fastploy.yaml in this GitHub repository: its default branch, or 400 with what to do when Fastploy's GitHub App cannot reach it",
        query: z.object({ owner: z.string().min(1), name: z.string().min(1) }),
        response: z.object({ defaultBranch: z.string() }),
        access: {
            kind: "inHandler",
            reason: "Organization admins with a full-role key, as for creating the Environment that will follow it.",
        },
    }),
    linkStack: defineContract({
        surface: "v1",
        method: "POST",
        path: "/stacks",
        summary: "Link an Environment to a fastploy.yaml in a GitHub repository",
        body: linkFileStackZodModel,
        response: fileStackSummaryZodModel,
        access: {
            kind: "inHandler",
            reason: "The body names the Environment; linking needs the access that creates Apps in its Project.",
        },
    }),
    getEnvironmentStack: defineContract({
        surface: "v1",
        method: "GET",
        path: "/environments/:environmentId/stack",
        summary: "The fastploy.yaml an Environment follows, its services and their addresses",
        params: z.object({ environmentId: z.string() }),
        response: fileStackSummaryZodModel,
        access: readEnvironment,
    }),
    unlinkStack: defineContract({
        surface: "v1",
        method: "DELETE",
        path: "/stacks/:stackId",
        summary: "Stop an Environment from following its fastploy.yaml; its Apps keep running",
        params: stackParams,
        response: z.undefined(),
        access: stackAccess("write"),
    }),
    setStackSettings: defineContract({
        surface: "v1",
        method: "POST",
        path: "/stacks/:stackId/settings",
        summary: "Change whether a push to the linked branch deploys by itself",
        params: stackParams,
        body: stackSettingsZodModel,
        response: fileStackSummaryZodModel,
        access: stackAccess("write"),
    }),
    getStack: defineContract({
        surface: "v1",
        method: "GET",
        path: "/stacks/:stackId",
        summary: "A fastploy.yaml Stack, its services and their addresses",
        params: stackParams,
        response: fileStackSummaryZodModel,
        access: stackAccess("read"),
    }),
    setStackPreviews: defineContract({
        surface: "v1",
        method: "POST",
        path: "/stacks/:stackId/previews",
        summary:
            "Turn Environment Previews on or off: each pull request into the branch gets an Environment that runs the file, deleted when it closes",
        params: stackParams,
        body: stackPreviewsZodModel,
        response: fileStackSummaryZodModel,
        access: stackAccess("write"),
    }),
    planStack: defineContract({
        surface: "v1",
        method: "POST",
        path: "/stacks/:stackId/plan",
        summary:
            "Plan the file on the linked branch, with images CI built for some services; with a release, an earlier deployment's commit and images; with a file in the body, preview that file instead",
        params: stackParams,
        body: planRequestZodModel,
        response: z.union([filePlanZodModel, planPreviewZodModel]),
        access: stackAccess("deploy"),
    }),
    getPlan: defineContract({
        surface: "v1",
        method: "GET",
        path: "/plans/:planId",
        summary: "A stored plan",
        params: z.object({ planId: z.string().uuid() }),
        response: filePlanZodModel,
        access: planAccess("read"),
    }),
    applyPlan: defineContract({
        surface: "v1",
        method: "POST",
        path: "/plans/:planId/apply",
        summary:
            "Apply a stored plan and deploy what changed; deleting services with deleteOrphans needs a full-role key and the right to delete Apps in the Project",
        params: z.object({ planId: z.string().uuid() }),
        body: applyRequestZodModel,
        response: applyResultZodModel,
        access: planAccess("deploy"),
    }),
    getStackDeployment: defineContract({
        surface: "v1",
        method: "GET",
        path: "/stack-deployments/:deploymentId",
        summary: "A Stack Deployment's status, commit, and each service's status and addresses",
        params: z.object({ deploymentId: z.string().uuid() }),
        response: stackDeploymentStatusZodModel,
        access: { kind: "resource", resource: "stackDeployment", param: "deploymentId", level: "read" },
        rateLimit: POLLED_RATE_LIMIT,
    }),
    listStackDeployments: defineContract({
        surface: "v1",
        method: "GET",
        path: "/stacks/:stackId/deployments",
        summary:
            "A Stack's latest deployments, newest first: ten unless limit says otherwise; with commit, only those of that commit; with idempotencyKey, the one an apply with that key started",
        params: stackParams,
        query: z.object({
            commit: z
                .string()
                .regex(/^[0-9a-f]{7,40}$/)
                .optional(),
            idempotencyKey: z.string().min(1).max(200).optional(),
            limit: z.coerce.number().int().min(1).max(50).optional(),
        }),
        response: z.array(stackDeploymentStatusZodModel),
        access: stackAccess("read"),
        rateLimit: POLLED_RATE_LIMIT,
    }),
    overrideFileFields: defineContract({
        surface: "v1",
        method: "POST",
        path: "/apps/:appId/file-overrides",
        summary:
            "Let the dashboard and API change fields fastploy.yaml sets for an App until the file next applies, which writes the file's values again",
        params: appParams,
        body: z.object({ fields: fieldsZodModel }),
        response: z.object({ overriddenFields: z.array(z.string()) }),
        access: writeApp,
    }),
    proposeAppFileChanges: defineContract({
        surface: "v1",
        method: "POST",
        path: "/apps/:appId/file-proposals",
        summary:
            "Open a pull request that writes an App's fields to fastploy.yaml as it runs them now (write), or removes them from the file (remove)",
        params: appParams,
        body: z.object({ fields: fieldsZodModel, mode: z.enum(["write", "remove"]) }),
        response: fileProposalZodModel,
        access: writeApp,
    }),
    proposeStackDrift: defineContract({
        surface: "v1",
        method: "POST",
        path: "/stacks/:stackId/file-proposals",
        summary: "Open one pull request that writes every field overridden in the Stack's Apps back to fastploy.yaml",
        params: stackParams,
        response: fileProposalZodModel,
        access: stackAccess("write"),
    }),
    setStackSecret: defineContract({
        surface: "v1",
        method: "POST",
        path: "/stacks/:stackId/secrets",
        summary:
            "Set a secret the Stack's latest plan waits for; the file is planned again, and a safe plan applies by itself when pushes deploy",
        params: stackParams,
        body: stackSecretZodModel,
        response: z.undefined(),
        access: stackAccess("write"),
    }),
    exportEnvironmentPullRequest: defineContract({
        surface: "v1",
        method: "POST",
        path: "/environments/:environmentId/export/pull-request",
        summary:
            "Open a pull request that adds the Environment, written as fastploy.yaml, to a repository's default branch",
        params: z.object({ environmentId: z.string() }),
        body: z.object({ repository: z.object({ owner: z.string().min(1), name: z.string().min(1) }) }),
        response: fileProposalZodModel,
        access: {
            kind: "inHandler",
            reason: "The access that creates Apps in the Environment's Project, with a full-role key that reaches it.",
        },
    }),
    exportEnvironment: defineContract({
        surface: "v1",
        method: "GET",
        path: "/environments/:environmentId/export",
        summary: "An Environment as fastploy.yaml, secrets as names only",
        params: z.object({ environmentId: z.string() }),
        response: z.object({ yaml: z.string(), gaps: z.array(z.object({ app: z.string(), reason: z.string() })) }),
        access: readEnvironment,
    }),
};
