import * as z from "zod";
import { appBuildMethodZodModel } from "./app-source-info.model";

const buildJobStatusEnumZod = z.union([
    z.literal("UNKNOWN"),
    z.literal("RUNNING"),
    z.literal("FAILED"),
    z.literal("SUCCEEDED"),
    z.literal("PENDING"),
]);

export const buildJobSchemaZod = z.object({
    name: z.string(),
    startTime: z.date(),
    completionTime: z.date().optional(),
    status: buildJobStatusEnumZod,
    gitCommit: z.string(),
    gitCommitMessage: z.string().optional(),
    deploymentId: z.string(),
    buildMethod: appBuildMethodZodModel.optional(),
    deploymentFailed: z.boolean().optional(),
});

export type BuildJobModel = z.infer<typeof buildJobSchemaZod>;
export type BuildJobStatus = z.infer<typeof buildJobStatusEnumZod>;
