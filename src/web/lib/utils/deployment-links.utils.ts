import { appPath, type EnvironmentRef } from "@/shared/utils/dashboard-paths.utils";

/** A Deployment's log in its App's Deployments tab, in the canvas's panel. */
export function deploymentLogsHref({ deploymentId, ...app }: EnvironmentRef & { appId: string; deploymentId: string }) {
    return appPath({ ...app, tab: "deployments", logs: deploymentId });
}
