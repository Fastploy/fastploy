import * as z from "zod";
import { defineSignal } from "./notify";

/** Work for a Server was made or changed; `kinds` names the only ones that did, where the sender knows. */
export const nodeWorkSignal = defineSignal(
    "fastploy_node_work",
    z.object({ nodeId: z.string().min(1).max(100), kinds: z.array(z.string().max(100)).max(50).optional() }),
);
