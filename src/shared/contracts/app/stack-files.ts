import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import { fileProposalZodModel } from "@/shared/model/file-proposal.model";
import { fileStackWorkspaceZodModel } from "@/shared/model/file-stack.model";
import { stackSecretZodModel } from "@/shared/model/stack-api.model";
import { appParams, writeApp } from "../app-resource";
import { projectsKey } from "./projects";

const stackParams = z.object({ stackId: z.string().uuid() });
const writeStack = { kind: "resource", resource: "stack", param: "stackId", level: "write" } as const;
const fieldsSchema = z.array(z.string().min(1).max(200)).min(1).max(100);

const stackChanged = ({ params }: { params?: Record<string, string> }) => [
    ["app", "stacks", params?.stackId],
    projectsKey(),
];

export const stackFilesContracts = {
    getStackPage: defineContract({
        surface: "app",
        method: "GET",
        path: "/stacks/:stackId",
        summary:
            "A fastploy.yaml Stack as its page shows it, with the file's text for those who can change it; an imported Compose Stack has no page",
        params: stackParams,
        response: z.discriminatedUnion("kind", [
            z.object({
                kind: z.literal("file"),
                stack: fileStackWorkspaceZodModel,
                projectName: z.string(),
                /** For the breadcrumb's Environment. */
                environmentCount: z.number().int(),
                canWrite: z.boolean(),
                canDelete: z.boolean(),
            }),
            z.object({ kind: z.literal("imported"), projectId: z.string(), environmentId: z.string() }),
        ]),
        access: { kind: "resource", resource: "stack", param: "stackId", level: "read" },
    }),
    proposeDriftToFile: defineContract({
        surface: "app",
        method: "POST",
        path: "/stacks/:stackId/file/propose-drift",
        summary: "One pull request that writes every field overridden in the Stack's Apps back to fastploy.yaml",
        params: stackParams,
        response: fileProposalZodModel,
        access: writeStack,
        invalidates: stackChanged,
    }),
    setStackSecret: defineContract({
        surface: "app",
        method: "POST",
        path: "/stacks/:stackId/secrets",
        summary: "Set a secret the Stack's plan waits for on one of its services",
        params: stackParams,
        body: stackSecretZodModel,
        response: z.undefined(),
        access: writeStack,
        invalidates: stackChanged,
    }),
    exportEnvironmentToRepository: defineContract({
        surface: "app",
        method: "POST",
        path: "/projects/:projectId/export-to-repository",
        summary:
            "A pull request that adds one of the Project's Environments, written as fastploy.yaml, to a repository",
        params: z.object({ projectId: z.string() }),
        body: z.object({
            environmentId: z.string().min(1),
            githubAppInstallationId: z.string().uuid(),
            githubRepositoryId: z.string().min(1),
        }),
        response: fileProposalZodModel,
        access: { kind: "resource", resource: "project", param: "projectId", level: "createApp" },
    }),
    overrideFileFields: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/file/override",
        summary: "Let the dashboard save these fields fastploy.yaml sets for the App, until the file next applies",
        params: appParams,
        body: z.object({ fields: fieldsSchema }),
        response: z.undefined(),
        access: writeApp,
        invalidates: ({ params }) => [["app", "apps", params?.appId], ["app", "stacks"], projectsKey()],
    }),
    proposeFileChanges: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/file/propose",
        summary:
            "A pull request that writes these fields to fastploy.yaml as the App runs them now (write), or removes them from it (remove)",
        params: appParams,
        body: z.object({ fields: fieldsSchema, mode: z.enum(["write", "remove"]) }),
        response: fileProposalZodModel,
        access: writeApp,
    }),
};
