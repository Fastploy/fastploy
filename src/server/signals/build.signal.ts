import * as z from "zod";
import { defineSignal } from "./notify";

/** The worker copies its log into the Deployment's while it runs, and hands its end to the Deployment. */
export const buildSignal = defineSignal("fastploy_build", z.object({ deploymentId: z.string().min(1).max(100) }));
