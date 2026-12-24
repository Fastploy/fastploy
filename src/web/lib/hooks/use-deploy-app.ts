import { useNavigate } from "@tanstack/react-router";
import { appContracts } from "@/shared/contracts/app";
import { hasUnsavedChanges } from "@/web/components/custom/settings-form-group.utils";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useAppStatus, useDeploymentActivity } from "@/web/lib/states/zustand.states";
import { deploymentLogsHref } from "@/web/lib/utils/deployment-links.utils";
import { Toast } from "@/web/lib/utils/toast.utils";

export type DeployableApp = {
    id: string;
    name: string;
    projectId: string;
    projectName: string;
    environmentId: string;
};

/**
 * Starts a Deployment with optimistic status: the App shows Queued at once, and
 * rolls back to what it was if the Compute refuses the request. Then it opens the new Deployment's
 * log, unless the page holds unsaved edits. Bulk actions pass `bulk`: no navigation and no toast per App. Resolves to whether it started.
 * Shared by the App header, ⌘K and the App list.
 */
export function useDeployApp() {
    const navigate = useNavigate();
    const updateAppStatus = useAppStatus((state) => state.updateAppStatus);
    const startActivity = useDeploymentActivity((state) => state.startActivity);
    const deployment = useApiMutation(appContracts.deployApp, { problems: "caller" });

    return async (app: DeployableApp, forceBuild = false, { bulk = false }: { bulk?: boolean } = {}) => {
        const deploymentId = crypto.randomUUID();
        // Queued until the Compute reports: a Git App's deploy may build or reuse an earlier build's image.
        const initialStatus = "PENDING";
        const previousStatus = useAppStatus.getState().appStatus.get(app.id);
        const identity = {
            appId: app.id,
            appName: app.name,
            projectId: app.projectId,
            projectName: app.projectName,
            environmentId: app.environmentId,
        };
        const activity = {
            ...identity,
            deploymentId,
            status: initialStatus,
            startedAt: new Date().toISOString(),
        } as const;
        updateAppStatus({
            ...identity,
            deploymentStatus: initialStatus,
            hasDeployment: true,
            deploymentId,
            // Without this the card's clock keeps counting from the previous deploy until the Compute reports.
            deploymentStartedAt: activity.startedAt,
        });
        startActivity(activity);
        try {
            const start = () =>
                deployment.mutateAsync({ params: { appId: app.id }, body: { forceBuild, deploymentId } });
            const started = bulk ? await start() : await Toast.fromMutation(start, "Deployment started", "Working…");
            if (!started) throw new Error("The deploy did not start.");
            // Unsaved edits would go with the tab they are in; the toast says the deploy started.
            if (!bulk && !hasUnsavedChanges())
                await navigate({ href: deploymentLogsHref({ ...identity, deploymentId }) });
            return true;
        } catch {
            updateAppStatus(previousStatus ?? { ...identity, deploymentStatus: "SHUTDOWN", hasDeployment: false });
            startActivity({ ...activity, status: "ERROR" });
            // A single deploy's toast already reported the failure; bulk callers report the count.
            return false;
        }
    };
}
