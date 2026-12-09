import type { DeploymentStatus } from "./deployment-info.model";

export interface DeploymentActivityModel {
    deploymentId: string;
    appId: string;
    appName: string;
    projectId: string;
    projectName: string;
    environmentId: string;
    status: DeploymentStatus;
    startedAt?: string;
}
