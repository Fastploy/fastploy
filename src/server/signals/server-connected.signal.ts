import * as z from "zod";
import { defineSignal } from "./notify";

/** A Server's Agent opened a session. The worker's jobs check what waits for one too, so a lost signal only delays it. */
export const serverConnectedSignal = defineSignal(
    "fastploy_server_connected",
    z.object({ serverId: z.string().min(1).max(100) }),
);
