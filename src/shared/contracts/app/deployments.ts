import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import { page, pageQuery } from "@/shared/api/paging";
import { AppExtendedZodModel } from "@/shared/model/app-extended.model";
import { deploymentInfoZodModel, imageCopyZodModel } from "@/shared/model/deployment-info.model";
import { RolePermissionEnum } from "@/shared/model/role-extended.model";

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
    /** How long its Build took; null for a Deployment that built nothing or whose Build has not finished. */
    buildSeconds: z.number().int().nullable(),
    createdAt: z.date(),
});

export type DeploymentRow = z.infer<typeof deploymentRow>;

/** Another Deployment of the App, by what it ran (a commit, or an image and its digest) and when it was requested. */
const otherDeployment = deploymentInfoZodModel.pick({
    deploymentId: true,
    createdAt: true,
    gitCommit: true,
    image: true,
    imageDigest: true,
});

const deploymentPage = z.object({
    app: AppExtendedZodModel,
    /** What the person may do with the App. */
    role: z.enum(RolePermissionEnum),
    deployment: deploymentInfoZodModel,
    /** When each step started and ended, as far as the Deployment got; its latest rollout's for a restarted one. */
    times: z.object({
        requestedAt: z.date(),
        buildStartedAt: z.date().nullable(),
        buildFinishedAt: z.date().nullable(),
        rolloutStartedAt: z.date().nullable(),
        /** When every Replica of it was available, so it served. */
        liveAt: z.date().nullable(),
        rolloutEndedAt: z.date().nullable(),
    }),
    /** Its live Replicas on each Server, and how many of them are ready. */
    replicas: z.array(z.object({ server: z.string(), replicas: z.number().int(), ready: z.number().int() })),
    /** The Deployment that ran before it, which it replaces. */
    previous: otherDeployment.nullable(),
    /** The Deployment the App runs now, when that is another one. */
    serving: otherDeployment.nullable(),
});

export type DeploymentPage = z.infer<typeof deploymentPage>;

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
    getDeployment: defineContract({
        surface: "app",
        method: "GET",
        path: "/deployments/:deploymentId",
        summary: "One Deployment as its page shows it: its App, when each step ran, its Replicas and what it replaces",
        params: z.object({ deploymentId: z.string().uuid() }),
        response: deploymentPage,
        access: {
            kind: "inHandler",
            reason: "The path names a Deployment without its App: the handler finds the App in the Organization and authorizes reading it.",
        },
    }),
};
