import { appContracts } from "@/shared/contracts/app";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useConfirmDialog, useDeploymentActivity } from "@/web/lib/states/zustand.states";
import { Toast } from "@/web/lib/utils/toast.utils";
import { cancelPrompt } from "./overview/deployments.utils";

/**
 * Cancels a Deployment once someone confirms what that does; the App header and the canvas's right-click menu
 * share it. Resolves to whether it was cancelled.
 */
export function useCancelDeployment() {
    const openDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const cancellation = useApiMutation(appContracts.cancelAppDeployment, { problems: "caller" });
    return async (appId: string, deployment: { deploymentId: string; status: string }) => {
        if (!(await openDialog(cancelPrompt(deployment.status)))) return false;
        const cancelled = await Toast.fromMutation(
            () =>
                cancellation.mutateAsync({ params: { appId, deploymentId: deployment.deploymentId } }).then(() => true),
            "Deployment cancelled",
        );
        if (!cancelled) return false;
        // The activity list knows it at once; the App's live status follows from the server.
        const { activities, startActivity } = useDeploymentActivity.getState();
        const activity = activities.find(({ deploymentId }) => deploymentId === deployment.deploymentId);
        if (activity) startActivity({ ...activity, status: "CANCELLED" });
        return true;
    };
}
