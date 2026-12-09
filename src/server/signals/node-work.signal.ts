import * as z from "zod";
import { defineSignal } from "./notify";

/** The API, which holds the Agent's long poll, answers it now. */
export const nodeWorkSignal = defineSignal("fastploy_node_work", z.object({ nodeId: z.string().min(1).max(100) }));
