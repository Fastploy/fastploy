import * as z from "zod";

/** One of an App's live Replicas as the logs and terminal pick it: its ID and what its Server last reported. */
export const replicaInfoZodModel = z.object({
    replicaId: z.string(),
    phase: z.string(),
    ready: z.boolean(),
    restarts: z.number().int(),
});

export type ReplicaInfoModel = z.infer<typeof replicaInfoZodModel>;

/** A Replica's phase in words: "RUNNING" reads "Running". */
export const replicaPhaseLabel = (phase: string) => phase.charAt(0) + phase.slice(1).toLowerCase();
