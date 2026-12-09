import * as z from "zod";

/** One entry of a Compute's Security activity history, as the Security tab and the REST API show it. */
export const securityActivityZodModel = z.object({
    id: z.string(),
    createdAt: z.date(),
    action: z.string(),
    summary: z.string(),
    serverName: z.string().nullable(),
    actor: z.object({
        type: z.enum(["USER", "API_KEY", "SYSTEM"]),
        name: z.string(),
    }),
    details: z.record(z.string(), z.unknown()),
});

export type SecurityActivityView = z.infer<typeof securityActivityZodModel>;
