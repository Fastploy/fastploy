import * as z from "zod";
import { defineContract, POLLED_RATE_LIMIT } from "@/shared/api/contract";
import { appDeploymentLogsResponseZodModel } from "@/shared/model/app-tail-log-entry";
import { deploymentDetailsResponseZodModel } from "@/shared/model/deployment-info.model";
import { appParams, deployApp, deploymentParams, readApp } from "../app-resource";

/**
 * A Deployment as it started: its status to follow, and while its first attempt waits on something that may recover,
 * such as an offline Server, why. The worker tries it again; it fails only when that does not pass.
 */
const startedDeploymentZodModel = deploymentDetailsResponseZodModel.pick({
    deploymentId: true,
    status: true,
    errorMessage: true,
});

export const deployContracts = {
    listDeployments: defineContract({
        surface: "v1",
        method: "GET",
        path: "/apps/:appId/deploy",
        summary: "List app deployments",
        params: appParams,
        response: deploymentDetailsResponseZodModel.array(),
        access: readApp,
    }),
    getDeployment: defineContract({
        surface: "v1",
        method: "GET",
        path: "/apps/:appId/deploy/:deploymentId",
        summary: "Get app deployment",
        params: deploymentParams,
        response: deploymentDetailsResponseZodModel,
        access: { kind: "resource", resource: "deployment", param: "deploymentId", level: "read" },
        rateLimit: POLLED_RATE_LIMIT,
    }),
    getDeploymentLogs: defineContract({
        surface: "v1",
        method: "GET",
        path: "/apps/:appId/deploy/:deploymentId/logs",
        summary: "Get app deployment logs",
        params: deploymentParams,
        query: z.object({ tailLines: z.coerce.number().int().positive().max(5000).optional() }),
        response: appDeploymentLogsResponseZodModel,
        access: { kind: "resource", resource: "deployment", param: "deploymentId", level: "read" },
    }),
    deployApp: defineContract({
        surface: "v1",
        method: "POST",
        path: "/apps/:appId/deploy",
        summary: "Deploy app; with tag, an image App deploys and keeps that tag, digest or reference of its repository",
        params: appParams,
        query: z.object({
            forceRebuild: z
                .enum(["true", "false"])
                .default("false")
                .transform((value) => value === "true"),
            tag: z.string().max(512).optional(),
        }),
        response: startedDeploymentZodModel,
        access: deployApp,
    }),
    rollbackDeployment: defineContract({
        surface: "v1",
        method: "POST",
        path: "/apps/:appId/deploy/:deploymentId/rollback",
        summary: "Deploy an earlier deployment again: its commit, settings, variables and Vault version",
        params: deploymentParams,
        response: startedDeploymentZodModel,
        access: { kind: "resource", resource: "deployment", param: "deploymentId", level: "deploy" },
    }),
    cancelDeployment: defineContract({
        surface: "v1",
        method: "POST",
        path: "/apps/:appId/deploy/:deploymentId/cancel",
        summary:
            "Cancel a deployment at any stage: queued or building, it never rolls out; rolling out, the version that ran before runs again, or with none the app stops",
        params: deploymentParams,
        response: z.object({ deploymentId: z.string(), status: z.literal("CANCELLED") }),
        access: { kind: "resource", resource: "deployment", param: "deploymentId", level: "deploy" },
    }),
    cancelStackDeployment: defineContract({
        surface: "v1",
        method: "POST",
        path: "/stacks/:stackId/deployments/cancel",
        summary:
            "Cancel the Stack's running deployment: services not deployed yet stay as they are, those deploying go back to the version that ran before",
        params: z.object({ stackId: z.string().uuid() }),
        response: z.object({ stackDeploymentId: z.string() }),
        access: { kind: "resource", resource: "stack", param: "stackId", level: "deploy" },
    }),
    getDeployHook: defineContract({
        surface: "v1",
        method: "GET",
        path: "/apps/:appId/deploy-hook",
        summary: "Whether the App has a Deploy hook URL. The URL itself is shown only when it is made",
        params: appParams,
        response: z.object({ exists: z.boolean() }),
        access: readApp,
    }),
    issueDeployHook: defineContract({
        surface: "v1",
        method: "POST",
        path: "/apps/:appId/deploy-hook",
        summary:
            "Make the App's Deploy hook URL when it has none; with rotate, a new one, and the old URL stops deploying. The URL is in the answer only when it is made: Fastploy keeps only its hash. A POST to it deploys the App, and anyone with it can, so the CLI never prints it",
        params: appParams,
        query: z.object({
            rotate: z
                .enum(["true", "false"])
                .default("false")
                .transform((value) => value === "true"),
        }),
        response: z.object({ url: z.string().optional(), created: z.boolean() }),
        // A full-role key: the URL keeps deploying after the key that made it is revoked.
        access: { kind: "resource", resource: "app", param: "appId", level: "write" },
    }),
    restartApp: defineContract({
        surface: "v1",
        method: "POST",
        path: "/apps/:appId/restart",
        summary:
            "Restart an app with the same image and settings; returns the Deployment it rolls out again, whose status says how the restart ends",
        params: appParams,
        response: z.object({ deploymentId: z.string() }),
        access: deployApp,
    }),
};
