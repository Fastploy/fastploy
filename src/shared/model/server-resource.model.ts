import * as z from "zod";

export const serverResourceZodModel = z.object({
    name: z.string(),
    cpuUsage: z.number(),
    cpuCapacity: z.number(),
    ramUsage: z.number(),
    ramCapacity: z.number(),
    diskUsageAbsolut: z.number().optional(),
    diskUsageCapacity: z.number().optional(),
});

export type ServerResourceModel = z.infer<typeof serverResourceZodModel>;
