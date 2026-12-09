import * as z from "zod";
import { defineSignal } from "./notify";

/** The worker claims and runs it. */
export const stackDeploymentSignal = defineSignal(
    "fastploy_stack_deployment",
    z.object({ stackDeploymentId: z.string().min(1).max(100) }),
);
