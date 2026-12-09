import * as z from "zod";

/** One Replica's log lines, each its time (RFC 3339) and its text. */
const appLogEntryZodModel = z.object({
    replica: z.string(),
    logs: z.string(),
});

export const appLogsResponseZodModel = z.object({
    appId: z.string(),
    lines: z.number().int().positive(),
    logs: z.array(appLogEntryZodModel),
});

export const appDeploymentLogsResponseZodModel = z.object({
    appId: z.string(),
    deploymentId: z.string(),
    tailLines: z.number().int().positive().nullable(),
    logs: z.string(),
});

export type AppLogEntryModel = z.infer<typeof appLogEntryZodModel>;
