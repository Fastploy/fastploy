import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import { page, pageQuery } from "@/shared/api/paging";
import { imageCopyZodModel } from "@/shared/model/deployment-info.model";

const DEPLOYMENT_STATUSES = [
    "PENDING",
    "BUILDING",
    "DEPLOYING",
    "APPLIED",
    "SUPERSEDED",
    "ERROR",
    "CANCELLED",
] as const;

const deploymentRow = z.object({
    id: z.string(),
    appId: z.string(),
    appName: z.string(),
    gitBranch: z.string().nullable(),
    projectId: z.string(),
    projectName: z.string(),
    environmentId: z.string(),
    environmentName: z.string(),
    status: z.string(),
    trigger: z.string(),
    triggeredBy: z.string().nullable(),
    forceBuild: z.boolean(),
    gitCommitHash: z.string().nullable(),
    gitCommitMessage: z.string().nullable(),
    image: z.string().nullable(),
    imageDigest: z.string().nullable(),
    errorMessage: z.string().nullable(),
    /** Where a failed Deployment stopped: BUILD, IMAGE, PREDEPLOY, ROLLOUT or CONFIG. */
    failedStage: z.string().nullable(),
    imageCopy: imageCopyZodModel.nullable(),
    createdAt: z.date(),
});

export type DeploymentRow = z.infer<typeof deploymentRow>;

export const deploymentsContracts = {
    listDeployments: defineContract({
        surface: "app",
        method: "GET",
        path: "/deployments",
        summary:
            "The Deployments of the Apps the person may read, newest first, by status, Project, Environment, App or trigger",
        query: pageQuery({
            status: z.enum(DEPLOYMENT_STATUSES).optional(),
            projectId: z.string().min(1).optional(),
            environmentId: z.string().min(1).optional(),
            appId: z.string().min(1).optional(),
            trigger: z.string().min(1).optional(),
            state: z.enum(["active", "failed"]).optional(),
            /** An App's name, the start of a commit SHA, or words of its message or image. */
            search: z.string().trim().min(1).max(200).optional(),
        }),
        response: page(deploymentRow),
        access: { kind: "signedIn" },
    }),
    getDeploymentsSummary: defineContract({
        surface: "app",
        method: "GET",
        path: "/deployments/summary",
        summary:
            "How many Deployments of the Apps the person may read are under way, and how many failed in the last day",
        response: z.object({
            active: z.number().int(),
            failedLastDay: z.number().int(),
            failedLastDayStillRunning: z.number().int(),
        }),
        access: { kind: "signedIn" },
    }),
};
