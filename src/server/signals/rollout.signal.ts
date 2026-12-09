import * as z from "zod";
import { defineSignal } from "./notify";

/** Only the worker follows rollouts, once each. */
export const rolloutSignal = defineSignal(
    "fastploy_rollout",
    z.object({ appId: z.string().min(1).max(100), deploymentId: z.string().min(1).max(100) }),
);
