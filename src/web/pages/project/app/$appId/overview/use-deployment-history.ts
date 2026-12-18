import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import {
    type DeploymentInfoModel,
    type DeploymentStatus as DeploymentStatusName,
    isDeploymentInProgress,
} from "@/shared/model/deployment-info.model";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation, useApiQuery } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { useAppStatus, useConfirmDialog, useDeploymentActivity } from "@/web/lib/states/zustand.states";
import { Toast } from "@/web/lib/utils/toast.utils";
import { ACTIVE, rollbackPrompt, withLiveStatus } from "./deployments.utils";

const LOAD_FAILED = "Couldn't load Deployments. Retry in a moment.";

/** The live deploy's ID and status, as the App's live status reports it. */
const liveDeploy = (liveDeploymentId?: string, liveDeploymentStatus?: DeploymentStatusName) =>
    liveDeploymentStatus ? { deploymentId: liveDeploymentId, deploymentStatus: liveDeploymentStatus } : undefined;

/**
 * How often the history is read while it may be behind: quickly for a deploy the activity knows about but the
 * history does not list yet (its row is being written), slower while one is active. Otherwise the App's live room
 * says when it changed.
 */
function historyInterval(appId: string, deployments: DeploymentInfoModel[] | undefined) {
    const live = useAppStatus.getState().appStatus.get(appId);
    const latestActivity = useDeploymentActivity
        .getState()
        .activities.find((activity) => activity.appId === appId)?.deploymentId;
    const merged = withLiveStatus(deployments, liveDeploy(live?.deploymentId, live?.deploymentStatus));
    if (latestActivity !== undefined && !merged?.some(({ deploymentId }) => deploymentId === latestActivity))
        return 1_500;
    return merged?.some(({ status }) => ACTIVE.has(status)) ? 5_000 : false;
}

/**
 * The App's live deploy, as its live status reports it: only that matters here, since replica counts and resource
 * versions change far more often.
 */
export function useLiveDeploy(appId: string) {
    const liveDeploymentId = useAppStatus((state) => state.appStatus.get(appId)?.deploymentId);
    const liveDeploymentStatus = useAppStatus((state) => state.appStatus.get(appId)?.deploymentStatus);
    return useMemo(() => liveDeploy(liveDeploymentId, liveDeploymentStatus), [liveDeploymentId, liveDeploymentStatus]);
}

/** The App's deploys, with the live deploy's status, read again as they change. */
export function useDeploymentHistory(appId: string) {
    const live = useLiveDeploy(appId);
    const query = useApiQuery(
        appContracts.listAppDeployments,
        { params: { appId } },
        { refetchInterval: (current) => historyInterval(appId, current.state.data) },
    );
    const merged = useMemo(() => withLiveStatus(query.data, live), [query.data, live]);
    const activeId = merged?.find(({ status }) => ACTIVE.has(status))?.deploymentId;
    const { refetch } = query;
    // Each new status of the live deploy rereads the history.
    useEffect(() => {
        if (live?.deploymentId) void refetch();
    }, [live, refetch]);

    const error = query.error && !query.data ? presentFailure(query.error).summary || LOAD_FAILED : undefined;
    return { deployments: merged, error, refresh: () => refetch(), activeId };
}

/** The Deployment a rollback brings back, as its confirmation names it. */
type RollBackTarget = Pick<
    DeploymentInfoModel,
    "deploymentId" | "createdAt" | "image" | "vault" | "gitCommit" | "gitCommitMessage"
>;

/**
 * Rolls an App back to one of its Deployments once someone confirms what comes back; resolves to the new Deployment's
 * ID, or undefined when they did not confirm or it did not start. The App's Deployments tab and the Deployments page
 * share it.
 */
export function useConfirmedRollBack() {
    const { formatDateTime } = useDateFormat();
    const openDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const rollBack = useApiMutation(appContracts.rollBackApp, { problems: "caller" });
    return async (appId: string, target: RollBackTarget, replacesInProgress = false) => {
        const prompt = rollbackPrompt(target, formatDateTime(target.createdAt), replacesInProgress);
        if (!(await openDialog({ ...prompt, okButton: "Roll back" }))) return undefined;
        const started = await Toast.fromMutation(
            () => rollBack.mutateAsync({ params: { appId, deploymentId: target.deploymentId } }),
            (result) => result.message,
        );
        return started ? started.deploymentId : undefined;
    };
}

/**
 * Deploys an earlier Deployment again once someone confirms, then opens the new one where `opens` says. Cancelling one
 * under way is the header's: the App has one open Deployment at a time, and the header offers it on every tab.
 */
export function useRollBack(
    app: Pick<AppExtendedModel, "id">,
    refresh: () => Promise<unknown>,
    history: DeploymentInfoModel[] | undefined,
    opens: (deploymentId: string) => string,
) {
    const navigate = useNavigate();
    const rollBack = useConfirmedRollBack();
    return async (item: DeploymentInfoModel) => {
        const latest = history?.[0];
        const started = await rollBack(app.id, item, !!latest && isDeploymentInProgress(latest.status));
        if (!started) return;
        await navigate({ href: opens(started), resetScroll: false });
        await refresh();
    };
}
