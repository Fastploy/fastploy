import * as z from "zod";
import { filePlanZodModel } from "./fastploy-plan.model";

const stackDeploymentZodModel = z.object({
    id: z.string(),
    status: z.string(),
    trigger: z.string(),
    releaseVersion: z.number(),
    errorMessage: z.string().nullish(),
    createdAt: z.date(),
    apps: z.array(
        z.object({
            id: z.string(),
            appId: z.string(),
            appName: z.string(),
            serviceName: z.string(),
            deploymentId: z.string(),
            status: z.string(),
            errorMessage: z.string().nullish(),
        }),
    ),
});

export type StackDeploymentModel = z.infer<typeof stackDeploymentZodModel>;

/**
 * A key of fastploy.yaml (`replicas`, `env.API_URL`) the dashboard overrides for a service, with its value in the
 * dashboard and in the file; none for a variable or extension.
 */
const fileOverrideZodModel = z.object({
    key: z.string(),
    dashboard: z.string().optional(),
    file: z.string().optional(),
});

export type FileOverride = z.infer<typeof fileOverrideZodModel>;

/** An Environment that follows a fastploy.yaml, as its page shows it. Never a variable value. */
export const fileStackWorkspaceZodModel = z.object({
    id: z.string(),
    name: z.string(),
    projectId: z.string(),
    environmentId: z.string(),
    environmentName: z.string(),
    /** Pushes to the branch apply safe plans; otherwise plans wait for someone to apply them. */
    autoDeploy: z.boolean(),
    /** Each pull request into the branch gets an Environment Preview. */
    previewsEnabled: z.boolean(),
    /** Set when this Stack is an Environment Preview: the pull request it follows. */
    previewPullRequest: z.number().nullable(),
    desiredState: z.string(),
    lifecycleStatus: z.string(),
    lifecycleError: z.string().nullish(),
    repository: z.object({ owner: z.string(), name: z.string(), branch: z.string(), path: z.string() }),
    plan: filePlanZodModel.optional(),
    /** The file as last planned, for people who can change the Stack. */
    fileText: z.string().optional(),
    members: z.array(
        z.object({
            id: z.string(),
            serviceName: z.string(),
            appId: z.string(),
            appName: z.string(),
            appType: z.string(),
            /** Its first domain; none for a private App. */
            hostname: z.string().nullable(),
            /** The image it runs, for a database's engine version. */
            image: z.string().nullable(),
            /** The commit its running Deployment was built from. */
            runningCommit: z.string().nullable(),
            volumes: z.array(z.object({ id: z.string(), name: z.string(), size: z.number() })),
            managedFields: z.array(z.string()),
            /** Managed fields saved in the dashboard since the file last applied ("Differs from fastploy.yaml"). */
            overriddenFields: z.array(z.string()).optional(),
            /** The file keys behind them, with the dashboard's and the file's values, which applying puts back. */
            overrides: z.array(fileOverrideZodModel).optional(),
        }),
    ),
    deployments: z.array(stackDeploymentZodModel),
});

export type FileStackWorkspaceModel = z.infer<typeof fileStackWorkspaceZodModel>;
