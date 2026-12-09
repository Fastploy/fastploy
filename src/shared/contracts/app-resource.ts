import * as z from "zod";

/** Shared by `/api/app` and `/api/v1`. */
export const appParams = z.object({ appId: z.string() });
/**
 * A Deployment's routes name the most specific resource: the resolver loads the Deployment through its App, which
 * must be the App the path names, and the level is the App's.
 */
export const deploymentParams = z.object({ appId: z.string(), deploymentId: z.string().uuid() });
export const readApp = { kind: "resource", resource: "app", param: "appId", level: "read" } as const;
export const deployApp = { kind: "resource", resource: "app", param: "appId", level: "deploy" } as const;
export const writeApp = { kind: "resource", resource: "app", param: "appId", level: "write" } as const;
