import * as z from "zod";
import { defineSignal } from "./notify";

/** What a Compute's system update waited for was reported. */
export const systemUpdateSignal = defineSignal(
    "fastploy_system_update",
    z.object({ computeId: z.string().min(1).max(100) }),
);
