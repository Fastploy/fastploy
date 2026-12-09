import * as z from "zod";
import { defineSignal } from "./notify";

/** Well under PostgreSQL's payload limit. */
export const MAX_SIGNALLED_REPLICAS = 64;

/** When more changed than one signal holds, `complete` is false and the listener reads every Replica of the Server. */
export const replicaSignal = defineSignal(
    "fastploy_replica",
    z.object({
        serverId: z.string().min(1).max(100),
        replicaIds: z.array(z.string().min(1).max(63)).max(MAX_SIGNALLED_REPLICAS),
        complete: z.boolean(),
    }),
);
