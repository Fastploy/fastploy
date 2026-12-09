import * as z from "zod";
import { defineSignal } from "./notify";

/** The worker claims and runs it. */
export const stackLifecycleSignal = defineSignal(
    "fastploy_stack_lifecycle",
    z.object({ operationId: z.string().min(1).max(100) }),
);
