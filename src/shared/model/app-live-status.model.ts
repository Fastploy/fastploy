import type { DeploymentStatus } from "./deployment-info.model";
import type { ReplicaPlacement } from "./replica-info.model";

export interface AppLiveStatusModel {
    appId: string;
    appName: string;
    projectId: string;
    projectName: string;
    /** Where the App lives, so a status can link to it. */
    environmentId: string;
    replicas?: number;
    readyReplicas?: number;
    /** The live Replicas `readyReplicas` counts from, oldest first, sent with the count so the two always agree. */
    placement?: ReplicaPlacement[];
    /**
     * The runtime's words on why fewer Replicas are ready than the App asks for; null clears an earlier one.
     * Raw text: the UI shows it only as technical detail.
     */
    notReadyReason?: string | null;
    /**
     * Why a Replica on a Server that was lost or can't be reached doesn't count as ready, and what brings it back, in
     * plain words; null clears an earlier one.
     */
    serverReason?: string | null;
    deploymentStatus: DeploymentStatus;
    /** Why the latest Deployment failed, while it is the one that counts; null clears an earlier reason. */
    errorMessage?: string | null;
    hasDeployment: boolean;
    deploymentId?: string;
    deploymentStartedAt?: string;
    /** Every Replica of the rollout under way is ready, and it checks they stay up before the deploy is done. */
    confirming?: boolean;
    /**
     * When someone stopped the App, while it reads stopped: it reads "Stopped" since then, not since its deploy. Null
     * clears an earlier one otherwise.
     */
    stoppedAt?: string | null;
    buildJobName?: string;
    resourceVersion?: { kind: "Job" | "Deployment"; value: string };
}
