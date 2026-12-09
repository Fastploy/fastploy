import type { DeploymentStatus } from "./deployment-info.model";

export interface AppLiveStatusModel {
    appId: string;
    appName: string;
    projectId: string;
    projectName: string;
    /** Where the App lives, so a status can link to it. */
    environmentId: string;
    replicas?: number;
    readyReplicas?: number;
    /**
     * The runtime's words on why fewer Replicas are ready than the App asks for; null clears an earlier one.
     * Raw text: the UI shows it only as technical detail.
     */
    notReadyReason?: string | null;
    deploymentStatus: DeploymentStatus;
    /** Why the latest Deployment failed, while it is the one that counts; null clears an earlier reason. */
    errorMessage?: string | null;
    hasDeployment: boolean;
    deploymentId?: string;
    deploymentStartedAt?: string;
    buildJobName?: string;
    resourceVersion?: { kind: "Job" | "Deployment"; value: string };
}
