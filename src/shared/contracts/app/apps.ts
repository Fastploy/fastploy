import * as z from "zod";
import { type ActivitySpec, defineContract } from "@/shared/api/contract";
import { AppExtendedZodModel } from "@/shared/model/app-extended.model";
import { deploymentInfoZodModel } from "@/shared/model/deployment-info.model";
import { appVariablesFormZodModel } from "@/shared/model/env-edit.model";
import {
    appAlertLevelsZodModel,
    appMetricPointZodModel,
    METRIC_RANGE_KEYS,
    type MetricRange,
    metricMarkerZodModel,
    replicaCpuZodModel,
} from "@/shared/model/metrics.model";
import { AppFileMountModel } from "@/shared/model/prisma.model";
import { replicaInfoZodModel } from "@/shared/model/replica-info.model";
import { replicaResourceInfoZodModel } from "@/shared/model/replica-resource-info.model";
import { RolePermissionEnum } from "@/shared/model/role-extended.model";
import { zeeliVaultLinkViewZodModel } from "@/shared/model/zeeli-vault.model";
import { appParams, deployApp, deploymentParams, readApp, writeApp } from "../app-resource";
import { githubInstallation, projectsKey } from "./projects";

const appChanged = ({ params }: { params?: Record<string, unknown> }) => [
    ["app", "apps", params?.appId],
    projectsKey(),
];

const onApp = (action: string, summary: string): ActivitySpec => ({
    action,
    target: (input) => ({ type: "app", id: input.params?.appId ?? "" }),
    summary: (input) => `${summary} ${input.params?.appId ?? ""}`,
});

/** The answer never carries it, whatever the row held. */
const withheld = z
    .string()
    .nullable()
    .transform(() => null);
const withheldString = z.string().transform(() => "");

/** Without their secrets. */
const gitConnectionView = z.object({
    id: z.string(),
    organizationId: z.string(),
    name: z.string(),
    provider: z.string(),
    host: z.string(),
    username: z.string().nullable(),
    encryptedToken: withheld,
    lastTestedAt: z.date().nullable(),
    lastTestSucceeded: z.boolean().nullable(),
    createdAt: z.date(),
    updatedAt: z.date(),
});

const registryConnectionView = gitConnectionView
    .omit({ host: true, encryptedToken: true })
    .extend({ registryHost: z.string(), encryptedPassword: withheld });

const storageConnectionView = z.object({
    id: z.string(),
    organizationId: z.string(),
    name: z.string(),
    bucketName: z.string(),
    endpoint: z.string(),
    region: z.string(),
    usePathStyle: z.boolean(),
    storageClass: z.string().nullable(),
    managed: z.boolean(),
    roleArn: z.string().nullable(),
    encryptedAccessKeyId: withheldString,
    encryptedSecretKey: withheldString,
    createdAt: z.date(),
    updatedAt: z.date(),
});

/** No recovery key; only its Storage Connection's name and kind. */
const volumeBackupView = z.object({
    id: z.string(),
    organizationId: z.string(),
    computeId: z.string(),
    environmentId: z.string().nullable(),
    appId: z.string().nullable(),
    volumeId: z.string().nullable(),
    storageConnectionId: z.string(),
    name: z.string(),
    kind: z.string(),
    databaseEngine: z.string().nullable(),
    databaseVersion: z.string().nullable(),
    schedule: z.string(),
    enabled: z.boolean(),
    /** An enabled database schedule waits for the App to start again. */
    databaseStopped: z.boolean().optional(),
    maxAttempts: z.number().int(),
    walUpload: z.string(),
    verificationMode: z.string(),
    verificationSchedule: z.string().nullable(),
    retentionMode: z.string(),
    retentionCount: z.number().int().nullable(),
    retentionDays: z.number().int().nullable(),
    keepHourly: z.number().int().nullable(),
    keepDaily: z.number().int().nullable(),
    keepWeekly: z.number().int().nullable(),
    keepMonthly: z.number().int().nullable(),
    keepYearly: z.number().int().nullable(),
    deletedAt: z.date().nullable(),
    createdAt: z.date(),
    updatedAt: z.date(),
    storageConnection: z.object({ name: z.string(), managed: z.boolean() }),
    lastRun: z.object({ status: z.string(), createdAt: z.date(), finishedAt: z.date().nullable() }).nullable(),
    /** None while the schedule is paused. */
    nextRunAt: z.date().nullable(),
});

const variablesView = z.object({ names: z.array(z.string()), form: appVariablesFormZodModel.optional() });

const stackMembership = z.object({
    stackId: z.string(),
    stackName: z.string(),
    projectId: z.string(),
    environmentId: z.string(),
    serviceName: z.string(),
    managedFields: z.array(z.string()).optional(),
    overriddenFields: z.array(z.string()),
    fileUrl: z.string().optional(),
    previews: z.boolean().optional(),
});

/** Another App of the Environment and the variables that join the two; a Compose `depends_on` names none. */
const appConnection = z.object({ appId: z.string(), name: z.string(), variables: z.array(z.string()) });

const getApp = defineContract({
    surface: "app",
    method: "GET",
    path: "/apps/:appId",
    summary: "An App as its page header and panel show it, with what the person may do with it",
    params: appParams,
    response: z.object({
        app: AppExtendedZodModel,
        role: z.enum(RolePermissionEnum),
        everDeployed: z.boolean(),
        stackMembership: stackMembership.nullable(),
        /** For the breadcrumb's switcher, the databases to connect to and the marks of the Apps it connects with. */
        projectApps: z.array(
            z.object({
                id: z.string(),
                name: z.string(),
                environmentId: z.string(),
                appType: z.string(),
                iconSource: z.string().nullable(),
            }),
        ),
        /** It lives in another Environment. */
        previewSource: z.object({ projectId: z.string(), environmentId: z.string(), appId: z.string() }).nullable(),
        /** Only those the person may read. */
        connectsTo: z.array(appConnection),
        /** The Apps whose variables reach this one, such as a database's: only those the person may read. */
        usedBy: z.array(appConnection),
    }),
    access: readApp,
});

const getAppSettings = defineContract({
    surface: "app",
    method: "GET",
    path: "/apps/:appId/settings",
    summary: "What the App's tabs read: credentials to pick from, Backups, variables, previews and pending changes",
    params: appParams,
    response: z.object({
        storageConnections: z.array(storageConnectionView),
        registryConnections: z.array(registryConnectionView),
        gitConnections: z.array(gitConnectionView),
        githubInstallations: z.array(githubInstallation),
        volumeBackups: z.array(volumeBackupView),
        gitSshPublicKey: z.string().optional(),
        pushDeploySiblings: z.number().int(),
        variables: variablesView,
        zeeliVaultLink: zeeliVaultLinkViewZodModel.nullable(),
        /** For the breadcrumb's Environment. */
        environmentCount: z.number().int(),
        previews: z.object({
            environments: z.array(z.object({ id: z.string(), name: z.string() })),
            variables: variablesView,
        }),
        /** Only for people who can change the App. */
        writable: z.object({ fileMounts: z.array(AppFileMountModel), hasDeployHook: z.boolean() }).optional(),
        /** For people who can deploy. */
        undeployed: z.array(z.string()).optional(),
        undeployedNeedsBuild: z.boolean().optional(),
        /** Why a deploy would stop, such as a reference to a database without a port or password. */
        undeployedProblem: z.string().optional(),
        /** The App's variables a deploy changes, marked in its list. */
        undeployedVariables: z.array(z.string()).optional(),
        /** What the running Deployment of a Git App was built from. */
        runningCommit: z
            .object({ hash: z.string(), branch: z.string().optional(), url: z.string().optional() })
            .optional(),
        privilegedAllowed: z.boolean(),
        /** The Servers of the App's Compute: placing Replicas apart needs two. */
        serverCount: z.number().int(),
    }),
    access: readApp,
});

export type AppPageView = z.infer<typeof getApp.response>;
export type AppSettingsView = z.infer<typeof getAppSettings.response>;

const deploymentStarted = z.object({ deploymentId: z.string() });

export const appsContracts = {
    getApp,
    getAppSettings,
    listAppDeployments: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/deployments",
        summary: "The App's recent Deployments and Builds, newest first",
        params: appParams,
        response: z.array(deploymentInfoZodModel),
        access: readApp,
    }),
    getDeploymentFileSource: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/deployments/:deploymentId/file-source",
        summary: "Where a fastploy.yaml App's Deployment took its settings from",
        params: deploymentParams,
        response: z
            .object({
                service: z.string(),
                path: z.string(),
                commit: z.string().optional(),
                url: z.string().optional(),
                keys: z.array(z.string()),
            })
            .nullable(),
        access: { kind: "resource", resource: "deployment", param: "deploymentId", level: "read" },
    }),
    getDeployState: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/deploy-state",
        summary:
            "What deploying the App now would change, and for a GitHub App the commit it runs and its branch's head",
        params: appParams,
        response: z.object({
            changes: z.array(z.string()),
            runningCommit: z.string().optional(),
            branchHead: z.string().optional(),
        }),
        access: deployApp,
    }),
    listAppReplicas: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/replicas",
        summary: "The App's live Replicas, oldest first",
        params: appParams,
        response: z.array(replicaInfoZodModel),
        access: readApp,
    }),
    listAppEvents: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/events",
        summary: "What happened to the App's Replicas recently, newest first",
        params: appParams,
        response: z.array(
            z.object({
                id: z.string(),
                replica: z.string(),
                eventTime: z.date(),
                note: z.string(),
                reason: z.string(),
                type: z.string(),
                count: z.number(),
            }),
        ),
        access: readApp,
    }),
    getAppResources: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/resources",
        summary: "The App's processor and memory use now",
        params: appParams,
        response: replicaResourceInfoZodModel,
        access: readApp,
    }),
    getAppMetrics: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/metrics",
        summary:
            "The App's usage history over a range, with its Deployments as markers and the usage Alert levels drawn on it",
        params: appParams,
        query: z.object({ range: z.enum(METRIC_RANGE_KEYS as [MetricRange, ...MetricRange[]]) }),
        response: z.object({
            points: z.array(appMetricPointZodModel),
            markers: z.array(metricMarkerZodModel),
            alertLevels: appAlertLevelsZodModel,
        }),
        access: readApp,
    }),
    getLiveAppMetrics: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/metrics/live",
        summary: "The App's usage now, for the Live range",
        params: appParams,
        response: appMetricPointZodModel.nullable(),
        access: readApp,
    }),
    getLiveReplicaCpu: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/metrics/live/replicas",
        summary: "Each of the App's Replicas' CPU now, for the Overview's Replica cards",
        params: appParams,
        response: z.array(replicaCpuZodModel),
        access: readApp,
    }),
    deployApp: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/deploy",
        summary: "Deploy the App; forceBuild builds it again, deploymentId names the Deployment the dashboard follows",
        params: appParams,
        body: z.object({ forceBuild: z.boolean().default(false), deploymentId: z.string().uuid().optional() }),
        response: deploymentStarted,
        access: deployApp,
        activity: onApp("app.deploy", "Deployed the App"),
        invalidates: appChanged,
    }),
    rollBackApp: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/deployments/:deploymentId/rollback",
        summary: "Deploy an earlier Deployment again: its image or commit, settings, variables and Vault version",
        params: deploymentParams,
        response: deploymentStarted.extend({ message: z.string() }),
        access: { kind: "resource", resource: "deployment", param: "deploymentId", level: "deploy" },
        destructive: true,
        activity: {
            action: "app.rollback",
            target: (input) => ({ type: "app", id: input.params?.appId ?? "" }),
            summary: (input) => `Rolled back to the Deployment ${input.params?.deploymentId ?? ""}`,
        },
        invalidates: appChanged,
    }),
    cancelAppDeployment: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/deployments/:deploymentId/cancel",
        summary:
            "Cancel a Deployment at any stage: queued or building, it never rolls out; rolling out, the version that ran before runs again",
        params: deploymentParams,
        response: z.undefined(),
        access: { kind: "resource", resource: "deployment", param: "deploymentId", level: "deploy" },
        destructive: true,
        activity: {
            action: "deployment.cancel",
            target: (input) => ({ type: "deployment", id: input.params?.deploymentId ?? "" }),
            summary: (input) => `Cancelled the Deployment ${input.params?.deploymentId ?? ""}`,
        },
        invalidates: appChanged,
    }),
    cancelStackDeployment: defineContract({
        surface: "app",
        method: "POST",
        path: "/stacks/:stackId/deployment/cancel",
        summary:
            "Cancel a Stack's running deployment: Apps not deployed yet stay as they are, the one deploying goes back",
        params: z.object({ stackId: z.string().uuid() }),
        response: z.undefined(),
        access: { kind: "resource", resource: "stack", param: "stackId", level: "deploy" },
        destructive: true,
        activity: {
            action: "stack.deployment.cancel",
            target: (input) => ({ type: "stack", id: input.params?.stackId ?? "" }),
            summary: (input) => `Cancelled the deployment of the Stack ${input.params?.stackId ?? ""}`,
        },
        invalidates: ({ params }) => [["app", "stacks", params?.stackId], projectsKey()],
    }),
    stopApp: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/stop",
        summary: "Stop the App's Replicas; its settings and data stay",
        params: appParams,
        response: z.undefined(),
        access: deployApp,
        destructive: true,
        activity: onApp("app.stop", "Stopped the App"),
        invalidates: appChanged,
    }),
    startApp: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/start",
        summary: "Start a stopped App again",
        params: appParams,
        response: z.undefined(),
        access: deployApp,
        invalidates: appChanged,
    }),
    restartApp: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/restart",
        summary: "Replace the App's Replicas with the same image and settings",
        params: appParams,
        response: z.undefined(),
        access: deployApp,
        invalidates: appChanged,
    }),
    replaceDeployHook: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/deploy-hook",
        summary: "A new Deploy hook ID for the App, replacing the current one; it is answered only here",
        params: appParams,
        response: z.object({ deployHookId: z.string().optional() }),
        access: writeApp,
        destructive: true,
        activity: onApp("app.deployHook.replace", "Replaced the Deploy hook of the App"),
        invalidates: appChanged,
    }),
};
