import { liveChangeSchema } from "@/shared/api/live";
import { defineSignal } from "./notify";

/** The API and the worker both publish; the API's Socket.IO tells the pages in its room. */
export const liveChangeSignal = defineSignal("fastploy_live_change", liveChangeSchema);
