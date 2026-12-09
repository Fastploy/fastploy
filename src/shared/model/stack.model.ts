import * as z from "zod";
import { appConfigurationZodModel } from "./app-configuration.model";

/**
 * A file's path inside a repository, such as `deploy/fastploy.yaml`: relative, `/` between its segments, and no
 * empty, `.` or `..` segment or backslash, which would reach outside the file once the path is part of a URL.
 */
export const repositoryPathZodModel = z
    .string()
    .trim()
    .min(1)
    .max(256)
    .refine(
        (path) =>
            !path.includes("\\") &&
            path
                .replace(/^\.\//, "")
                .split("/")
                .every((segment) => segment !== "" && segment !== "." && segment !== ".."),
        "Enter a path inside the repository, such as deploy/fastploy.yaml: no leading /, no . or .. folders and no backslashes.",
    );

const stackIssueZodModel = z.object({
    severity: z.enum(["ERROR", "WARNING"]),
    code: z.string(),
    message: z.string(),
    serviceName: z.string().optional(),
    path: z.string().optional(),
});

const stackPortZodModel = z.object({
    target: z.number().int().min(1).max(65535),
    published: z.number().int().min(1).max(65535).optional(),
    protocol: z.enum(["TCP", "UDP"]).default("TCP"),
});

const stackVolumeZodModel = z.object({
    source: z.string(),
    target: z.string().startsWith("/"),
    readOnly: z.boolean().default(false),
    size: z.number().int().positive().optional(),
});

const stackServiceZodModel = z.object({
    name: z.string(),
    image: z.string().optional(),
    build: z
        .object({
            context: z.string(),
            dockerfile: z.string(),
            target: z.string().optional(),
            args: z.record(z.string(), z.string()).optional(),
        })
        .optional(),
    command: z.array(z.string()).default([]),
    entrypoint: z.array(z.string()).nullable().optional(),
    arguments: z.array(z.string()).nullable().optional(),
    configuration: appConfigurationZodModel.optional(),
    networks: z.array(z.string()).optional(),
    internalNetwork: z.boolean().optional(),
    dependencyConditions: z.record(z.string(), z.enum(["service_started", "service_healthy"])).optional(),
    environment: z.record(z.string(), z.string()).default({}),
    environmentSources: z.record(z.string(), z.array(z.string())).default({}),
    dependsOn: z.array(z.string()).default([]),
    ports: stackPortZodModel.array().default([]),
    volumes: stackVolumeZodModel.array().default([]),
    replicas: z.number().int().min(0).default(1),
    cpuReservation: z.number().int().positive().optional(),
    cpuLimit: z.number().int().positive().optional(),
    memoryReservation: z.number().int().positive().optional(),
    memoryLimit: z.number().int().positive().optional(),
    /** fastploy.yaml: PostgreSQL extensions to create once the database runs, before its dependents deploy. */
    extensions: z.array(z.string()).optional(),
});

export const stackSpecZodModel = z.object({
    name: z.string(),
    services: stackServiceZodModel.array().min(1),
    namedVolumes: z.array(z.string()).default([]),
});

const stackSourceZodModel = z.discriminatedUnion("sourceType", [
    z.object({
        sourceType: z.literal("INLINE"),
        sourceYaml: z.string().min(1, "Compose YAML is required."),
    }),
    z.object({
        sourceType: z.literal("GITHUB"),
        githubAppInstallationId: z.string().min(1),
        githubRepositoryId: z.string().min(1),
        githubRepositoryOwner: z.string().min(1),
        githubRepositoryName: z.string().min(1),
        gitBranch: z.string().min(1),
        composePath: repositoryPathZodModel,
        sourceYaml: z.string().min(1, "Compose YAML is required."),
        sourceCommitSha: z.string().min(1),
    }),
]);

export const saveStackDraftZodModel = z.object({
    stackId: z.string().optional(),
    projectId: z.string().min(1),
    environmentId: z.string().min(1),
    name: z.string().trim().min(1).max(80),
    envFile: z.string().default(""),
    source: stackSourceZodModel,
});

/** A service picked for a public URL; `port` is the one it listens on when Compose names none. */
export const publicStackServicesZodModel = z
    .array(
        z.object({
            name: z.string().min(1).max(100),
            port: z.number().int().min(1).max(65_535).optional(),
        }),
    )
    .max(100);

export type PublicStackService = z.infer<typeof publicStackServicesZodModel>[number];
export type StackIssue = z.infer<typeof stackIssueZodModel>;
export type StackPort = z.infer<typeof stackPortZodModel>;
export type StackVolume = z.infer<typeof stackVolumeZodModel>;
export type StackService = z.infer<typeof stackServiceZodModel>;
export type StackSpec = z.infer<typeof stackSpecZodModel>;
export type SaveStackDraftInput = z.infer<typeof saveStackDraftZodModel>;

export const stackAnalysisZodModel = z.object({
    spec: stackSpecZodModel.optional(),
    issues: z.array(stackIssueZodModel),
    sourceContentHash: z.string(),
    missingVariables: z.array(z.string()),
});

export type StackAnalysis = z.infer<typeof stackAnalysisZodModel>;

export type StackAppMembershipModel = {
    stackId: string;
    stackName: string;
    projectId: string;
    environmentId: string;
    serviceName: string;
    managedFields?: string[];
    /** Managed fields saved in the dashboard since the file last applied; the next apply overwrites them. */
    overriddenFields: string[];
    /** The fastploy.yaml on GitHub, at the branch the Stack follows. */
    fileUrl?: string;
    /** The Stack gives pull requests Environment Previews, which deploy this service with its Preview variables. */
    previews?: boolean;
};
