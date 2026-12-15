import * as z from "zod";
import {
    AppBasicAuthModel,
    AppDomainModel,
    AppFileMountModel,
    AppModel,
    AppPortModel,
    AppPublicPortModel,
    AppVolumeModel,
    ComputeModel,
    EnvironmentModel,
    ProjectModel,
} from "./prisma.model";
import { appPublicPortWriteShape } from "./public-port-edit.model";

/** Credentials Deployments and builds read. Pages and the REST API never receive them. */
const appCredentialColumns = { gitToken: true, containerRegistryPassword: true, dockerBuildArgs: true } as const;

const appExtendedShape = () =>
    // The hash of the deploy hook ID stays on the server.
    AppModel.omit({ ...appCredentialColumns, deployHookIdHash: true }).extend({
        // Defaults keep Deployment snapshots written before these columns existed decodable.
        healthCheckStartPeriodSeconds: z.number().int().default(0),
        watchPaths: z.array(z.string()).default([]),
        connectionPooling: z.boolean().default(false),
        connectionPoolSize: z.number().int().default(20),
        protection: z.string().default("NONE"),
        project: ProjectModel,
        environment: EnvironmentModel.extend({ compute: ComputeModel }),
        domains: AppDomainModel.extend({
            domain: z
                .object({
                    name: z.string(),
                    cloudflareZoneId: z.string().nullish(),
                    cloudflareZoneName: z.string().nullish(),
                })
                .nullish(),
        }).array(),
        appPorts: AppPortModel.extend({ protocol: z.string().default("TCP") }).array(),
        publicPorts: AppPublicPortModel.array(),
        // File contents may be credentials: only execution and people who can change the App read them.
        appFileMounts: AppFileMountModel.omit({ content: true }).array(),
        appVolumes: AppVolumeModel.extend({ readOnly: z.boolean().default(false) }).array(),
        appBasicAuths: AppBasicAuthModel.omit({ password: true }).array(),
    });

/**
 * Without variable values, file contents, credentials, the deploy hook ID hash or the Compute's agent credential hash.
 */
export const AppExtendedZodModel = z.lazy(appExtendedShape);

export type AppExtendedModel = z.infer<typeof AppExtendedZodModel>;

const variablesZodModel = z.record(z.string(), z.string());

/**
 * Snapshots also carry the Environment's shared variables and what referenced services offer; a preview's carries its
 * Preview variables as `variables`. Never sent to a page or API client.
 */
export const AppExecutionZodModel = z.lazy(() =>
    appExtendedShape().extend({
        ...AppModel.pick(appCredentialColumns).shape,
        variables: variablesZodModel,
        appFileMounts: AppFileMountModel.array(),
        appBasicAuths: AppBasicAuthModel.array(),
        // A deploy reads each Volume's handle and its Environment's state from the database, never from the snapshot,
        // so a snapshot without them decodes.
        appVolumes: AppVolumeModel.extend({
            readOnly: z.boolean().default(false),
            handle: z.string().default(""),
        }).array(),
        environment: EnvironmentModel.extend({
            deployedAt: z.date().nullable().default(null),
            compute: ComputeModel,
            sharedVariables: variablesZodModel.optional(),
            // Read with the snapshot.
            serviceVariables: z.record(z.string(), variablesZodModel).optional(),
            // The App's tasks wait for them.
            serviceEndpoints: z.array(z.string()).optional(),
        }),
    }),
);

export type AppExecutionModel = z.infer<typeof AppExecutionZodModel>;

export const subItemWriteMeta = z.object({
    id: z.string().optional(),
    appId: z.string().optional(),
    createdAt: z.date().optional(),
    updatedAt: z.date().optional(),
});

const omitFields: {
    createdAt: true;
    updatedAt: true;
} = { createdAt: true, updatedAt: true };

/** Its image, its Server, their state and a move under way are the control plane's. */
export const appVolumeWriteZodModel = AppVolumeModel.omit({
    handle: true,
    serverId: true,
    state: true,
    stateError: true,
    imageSize: true,
    movingSince: true,
}).merge(subItemWriteMeta);

/** `id` absent creates; server fields are stripped. */
export const AppExtendedWriteZodModel = AppModel.omit({
    ...omitFields,
    // Previews are created from pull requests, never by API clients.
    previewSourceAppId: true,
    previewPullRequest: true,
    // Chosen on the App's Variables tab, like the variables themselves, with the names its builds read.
    vaultSelection: true,
    vaultKeys: true,
    buildVariableNames: true,
    // Chosen with the App's Preview variables in its previews settings, which check the Environment.
    previewEnvironmentId: true,
    // Set by Fastploy when someone who can change the App asks for a new Webhook URL.
    deployHookIdHash: true,
    // Deletion runs through DELETE, which checks the permission to delete Apps.
    deletionStatus: true,
    deletionError: true,
    deletionAttempts: true,
    deletionRequestedAt: true,
    deletionStartedAt: true,
    // Chosen when the database is created; the extensions change through its Extensions, which mount them.
    postgresMajor: true,
    postgresExtensions: true,
}).extend({
    healthCheckStartPeriodSeconds: AppModel.shape.healthCheckStartPeriodSeconds.default(0),
    watchPaths: AppModel.shape.watchPaths.default([]),
    protection: AppModel.shape.protection.optional(),
    id: z.string().optional(),
    appPorts: AppPortModel.merge(subItemWriteMeta).omit(omitFields).array(),
    publicPorts: AppPublicPortModel.merge(subItemWriteMeta)
        .omit({ ...omitFields, computeId: true })
        .extend(appPublicPortWriteShape)
        .array(),
    appFileMounts: AppFileMountModel.merge(subItemWriteMeta).omit(omitFields).array(),
    appVolumes: appVolumeWriteZodModel.omit(omitFields).array(),
    appBasicAuths: AppBasicAuthModel.merge(subItemWriteMeta).omit(omitFields).array(),
});

type AppExtendedWriteModel = z.infer<typeof AppExtendedWriteZodModel>;

export type AppExtendedSaveModel = AppExtendedWriteModel & { variables?: Record<string, string> };
