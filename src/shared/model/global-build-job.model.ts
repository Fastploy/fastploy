import * as z from "zod";
import { buildJobSchemaZod } from "./build-job";

export const globalBuildJobSchemaZod = buildJobSchemaZod.extend({
    appId: z.string(),
    projectId: z.string(),
    appName: z.string(),
    projectName: z.string(),
    environmentId: z.string(),
    environmentName: z.string(),
    computeId: z.string(),
    computeName: z.string(),
    completionTime: z.date().optional(),
    orphaned: z.boolean().optional(),
});

export type GlobalBuildJobModel = z.infer<typeof globalBuildJobSchemaZod>;
