import * as z from "zod";

export const replicaResourceInfoZodModel = z.object({
    cpuPercent: z.number(),
    cpuAbsolutCores: z.number(),
    ramPercent: z.number(),
    ramAbsolutBytes: z.number(),
});

export type ReplicaResourceInfoModel = z.infer<typeof replicaResourceInfoZodModel>;
