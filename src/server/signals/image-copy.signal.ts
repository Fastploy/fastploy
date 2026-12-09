import * as z from "zod";
import { defineSignal } from "./notify";

/** The worker copies a PostgreSQL Deployment's images into its Compute's registry, then deploys it on. */
export const imageCopySignal = defineSignal(
    "fastploy_image_copy",
    z.object({ appId: z.string().min(1).max(100), deploymentId: z.string().min(1).max(100) }),
);
