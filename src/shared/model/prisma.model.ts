import * as z from "zod";
import { isStopSignal, stopGracePeriodZodModel } from "./stop-signal.model";

// Scalar mirrors of prisma/schema.prisma models; keep fields in sync when the schema changes.
// Encrypted App variables and Preview variables are left out: they are decrypted into
// `AppExecutionModel.variables` server side and never cross an API or page boundary. So is the
// Compute's agent credential hash, which only agent authentication reads.

export const AppModel = z.object({
    id: z.string(),
    name: z.string(),
    appType: z.string().default("APP"),
    iconSource: z.string().nullish(),
    projectId: z.string(),
    environmentId: z.string(),
    sourceType: z.string().default("GIT"),
    buildMethod: z.string().default("AUTOMATIC"),
    containerImageSource: z.string().nullish(),
    containerRegistryConnectionId: z.string().nullish(),
    containerRegistryUsername: z.string().nullish(),
    containerRegistryPassword: z.string().nullish(),
    startCommand: z.string().nullish(),
    preDeployCommand: z.string().nullish(),
    preDeployBackup: z.boolean().default(false),
    securityContextRunAsUser: z.number().int().nullish(),
    securityContextRunAsGroup: z.number().int().nullish(),
    securityContextFsGroup: z.number().int().nullish(),
    securityContextPrivileged: z.boolean().nullish(),
    gitUrl: z.string().nullish(),
    gitBranch: z.string().nullish(),
    gitConnectionId: z.string().nullish(),
    githubAppInstallationId: z.string().nullish(),
    githubRepositoryId: z.string().nullish(),
    githubRepositoryOwner: z.string().nullish(),
    githubRepositoryName: z.string().nullish(),
    gitUsername: z.string().nullish(),
    gitToken: z.string().nullish(),
    dockerfilePath: z.string().default("./Dockerfile"),
    dockerBuildContext: z.string().nullish(),
    dockerBuildTarget: z.string().nullish(),
    dockerBuildArgs: z.string().nullish(),
    rootDirectory: z.string().nullish(),
    buildVariableNames: z.array(z.string()).default([]),
    autoDeploy: z.boolean().default(true),
    deployTrigger: z.string().default("PUSH"),
    watchPaths: z.array(z.string()),
    previewEnvironmentId: z.string().nullish(),
    previewSourceAppId: z.string().nullish(),
    previewPullRequest: z.number().int().nullish(),
    replicas: z.number().int().default(1),
    /** RUNNING or STOPPED; absent on an App that was not read from the database. */
    desiredState: z.string().optional(),
    vaultSelection: z.string().default("ALL"), // ALL | SELECTED | NONE
    vaultKeys: z.array(z.string()).default([]),
    autoscalingEnabled: z.boolean(),
    autoscalingMinReplicas: z.number().int().default(1),
    autoscalingMaxReplicas: z.number().int().default(3),
    autoscalingCpuUtilization: z.number().int().default(70),
    availabilityMode: z.string().default("PREFER_SPREADING"),
    memoryReservation: z.number().int().nullish(),
    memoryLimit: z.number().int().nullish(),
    cpuReservation: z.number().int().nullish(),
    cpuLimit: z.number().int().nullish(),
    deployHookIdHash: z.string().nullish(),
    inboundTraffic: z.string().default("ALLOW_ALL"),
    outboundTraffic: z.string().default("ALLOW_ALL"),
    networkPolicyPeerAppIds: z.string().nullish(),
    protection: z.string().default("NONE"), // NONE | PASSWORD | TEAM
    rateLimit: z.string().default("OFF"), // OFF | NORMAL | STRICT | CUSTOM
    rateLimitAverage: z.number().int().nullish(),
    rateLimitPeriod: z.string().default("SECOND"), // SECOND | MINUTE
    rateLimitBurst: z.number().int().nullish(),
    rateLimitConcurrent: z.number().int().nullish(),
    allowedAddresses: z.array(z.string()).default([]),
    securityHeaders: z.boolean().default(false),
    postgresMajor: z.number().int().nullish(),
    postgresExtensions: z.array(z.string()).default([]),
    connectionPooling: z.boolean(),
    connectionPoolSize: z.number().int(),
    publicDomain: z.string().nullish(),
    deletionStatus: z.string().nullish(),
    deletionError: z.string().nullish(),
    deletionAttempts: z.number().int().optional(),
    deletionRequestedAt: z.date().nullish(),
    deletionStartedAt: z.date().nullish(),
    healthChechHttpGetPath: z.string().nullish(),
    healthCheckHttpScheme: z.string().nullish(),
    healthCheckHttpHeadersJson: z.string().nullish(),
    healthCheckHttpPort: z.number().int().nullish(),
    healthCheckPeriodSeconds: z.number().int().default(15),
    healthCheckTimeoutSeconds: z.number().int().default(5),
    healthCheckFailureThreshold: z.number().int().default(3),
    healthCheckTcpPort: z.number().int().nullish(),
    healthCheckCommand: z.string().nullish(),
    healthCheckStartPeriodSeconds: z.number().int(),
    healthCheckStartIntervalSeconds: z.number().int().min(1).default(5),
    stopSignal: z.string().refine(isStopSignal, "Use a Linux signal's name, such as SIGINT.").nullish(),
    stopGracePeriodSeconds: stopGracePeriodZodModel.nullish(),
    createdAt: z.date(),
    updatedAt: z.date(),
});

export const AppBasicAuthModel = z.object({
    id: z.string(),
    username: z.string(),
    password: z.string(),
    passwordVariable: z.string().nullish(),
    appId: z.string(),
    createdAt: z.date(),
    updatedAt: z.date(),
});

export const AppFileMountModel = z.object({
    id: z.string(),
    containerMountPath: z.string(),
    content: z.string(),
    appId: z.string(),
    createdAt: z.date(),
    updatedAt: z.date(),
});

export const AppPortModel = z.object({
    id: z.string(),
    appId: z.string(),
    port: z.number().int(),
    protocol: z.string().default("TCP"),
    createdAt: z.date(),
    updatedAt: z.date(),
});

export const AppPublicPortModel = z.object({
    id: z.string(),
    appId: z.string(),
    computeId: z.string(),
    port: z.number().int(),
    publicPort: z.number().int(),
    protocol: z.string().default("TCP"),
    keepClientAddress: z.boolean().default(false),
    createdAt: z.date(),
    updatedAt: z.date(),
});

export const AppVolumeModel = z.object({
    id: z.string(),
    containerMountPath: z.string(),
    size: z.number().int(),
    sharedAccess: z.boolean(),
    shareWithOtherApps: z.boolean(),
    sharedVolumeId: z.string().nullish(),
    stackVolumeName: z.string().nullish(),
    readOnly: z.boolean(),
    handle: z.string(),
    serverId: z.string().nullish(),
    state: z.string().default("PENDING"),
    stateError: z.string().nullish(),
    imageSize: z.number().int().nullish(),
    movingSince: z.date().nullish(),
    appId: z.string(),
    createdAt: z.date(),
    updatedAt: z.date(),
});

export const ComputeModel = z.object({
    id: z.string(),
    organizationId: z.string(),
    name: z.string(),
    status: z.string().default("CONNECTING"),
    privateNetworkCidr: z.string().nullish(),
    agentVersion: z.string().nullish(),
    agentEnrolledAt: z.date().nullish(),
    agentLastSeenAt: z.date().nullish(),
    agentRevokedAt: z.date().nullish(),
    registryHost: z.string().nullish(),
    addressLabel: z.string().nullish(),
    createdAt: z.date(),
    updatedAt: z.date(),
});

export const EnvironmentModel = z.object({
    id: z.string(),
    organizationId: z.string(),
    projectId: z.string(),
    computeId: z.string(),
    name: z.string(),
    slug: z.string(),
    type: z.string().default("PRODUCTION"),
    protected: z.boolean(),
    deployedAt: z.date().nullable(),
    createdAt: z.date(),
    updatedAt: z.date(),
});

export const ProjectModel = z.object({
    id: z.string(),
    name: z.string(),
    organizationId: z.string(),
    createdAt: z.date(),
    updatedAt: z.date(),
});

export const AppDomainModel = z.object({
    id: z.string(),
    hostname: z.string(),
    pathPrefix: z.string().default("/"),
    port: z.number().int(),
    appId: z.string(),
    domainId: z.string().nullish(),
    cloudflareProxied: z.boolean().default(false),
    status: z.string().default("PENDING_VERIFICATION"),
    statusMessage: z.string().nullish(),
    lastCheckedAt: z.date().nullish(),
    createdAt: z.date(),
    updatedAt: z.date(),
});
