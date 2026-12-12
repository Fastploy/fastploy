import * as z from "zod";
import { appSourceTypeZodModel, appTypeZodModel } from "./app-source-info.model";
import { AppFileMountModel, AppModel, AppPortModel, AppVolumeModel } from "./prisma.model";

const appModelWithRelations = z.lazy(() =>
    AppModel.extend({
        projectId: z.undefined().optional(),
        environmentId: z.undefined().optional(),
        autoscalingEnabled: z.undefined().optional(),
        autoscalingMinReplicas: z.undefined().optional(),
        autoscalingMaxReplicas: z.undefined().optional(),
        autoscalingCpuUtilization: z.undefined().optional(),
        availabilityMode: z.undefined().optional(),
        buildMethod: z.undefined().optional(),
        dockerfilePath: z.undefined().optional(),
        buildVariableNames: z.undefined().optional(),
        healthCheckStartPeriodSeconds: AppModel.shape.healthCheckStartPeriodSeconds.optional(),
        healthCheckStartIntervalSeconds: AppModel.shape.healthCheckStartIntervalSeconds.optional(),
        autoDeploy: z.undefined().optional(),
        deployTrigger: z.undefined().optional(),
        watchPaths: z.undefined().optional(),
        previewEnvironmentId: z.undefined().optional(),
        vaultSelection: z.undefined().optional(),
        vaultKeys: z.undefined().optional(),
        connectionPooling: z.undefined().optional(),
        preDeployBackup: z.undefined().optional(),
        connectionPoolSize: z.undefined().optional(),
        publicDomain: z.undefined().optional(),
        protection: z.undefined().optional(),
        rateLimit: z.undefined().optional(),
        rateLimitAverage: z.undefined().optional(),
        rateLimitPeriod: z.undefined().optional(),
        rateLimitBurst: z.undefined().optional(),
        rateLimitConcurrent: z.undefined().optional(),
        allowedAddresses: z.undefined().optional(),
        securityHeaders: z.undefined().optional(),
        postgresExtensions: z.undefined().optional(),
        appType: appTypeZodModel,
        sourceType: appSourceTypeZodModel,
        variables: z.record(z.string(), z.string()),
        id: z.undefined().optional(),
        createdAt: z.undefined().optional(),
        updatedAt: z.undefined().optional(),
    }),
);

const appTemplateInputSettingsZodModel = z.object({
    key: z.string(),
    label: z.string(),
    value: z.any(),
    isEnvVar: z.boolean(),
    randomGeneratedIfEmpty: z.boolean(),
});
export type AppTemplateInputSettingsModel = z.infer<typeof appTemplateInputSettingsZodModel>;

const appTemplateContentZodModel = z.object({
    inputSettings: appTemplateInputSettingsZodModel.array(),
    appModel: appModelWithRelations,
    appVolumes: AppVolumeModel.extend({
        readOnly: AppVolumeModel.shape.readOnly.optional(),
        sharedAccess: AppVolumeModel.shape.sharedAccess.optional(),
        id: z.undefined().optional(),
        handle: z.undefined().optional(),
        serverId: z.undefined().optional(),
        state: z.undefined().optional(),
        stateError: z.undefined().optional(),
        imageSize: z.undefined().optional(),
        movingSince: z.undefined().optional(),
        appId: z.undefined().optional(),
        createdAt: z.undefined().optional(),
        updatedAt: z.undefined().optional(),
    }).array(),
    appFileMounts: AppFileMountModel.extend({
        id: z.undefined().optional(),
        appId: z.undefined().optional(),
        createdAt: z.undefined().optional(),
        updatedAt: z.undefined().optional(),
    }).array(),
    appPorts: AppPortModel.extend({
        protocol: AppPortModel.shape.protocol.optional(),
        id: z.undefined().optional(),
        appId: z.undefined().optional(),
        createdAt: z.undefined().optional(),
        updatedAt: z.undefined().optional(),
    }).array(),
});
export type AppTemplateContentModel = z.infer<typeof appTemplateContentZodModel>;

export const appTemplateZodModel = z.object({
    name: z.string(),
    /** One line for the New menu, which also searches it. */
    description: z.string(),
    iconName: z.string().nullish(),
    templates: appTemplateContentZodModel.array(),
});

export type AppTemplateModel = z.infer<typeof appTemplateZodModel>;

/** What the New menu shows of a template: the module with its settings never reaches the browser. */
export type TemplateOption = {
    name: string;
    description: string;
    iconName?: string | null;
    /** The versions it runs: more than one when the person chooses, as PostgreSQL's majors. */
    versions: string[];
    /** How its Apps' first deploys went across the platform, once there are enough to mean something. */
    stats?: TemplateStats;
};

export type TemplateStats = { deploys: number; successRate: number };
