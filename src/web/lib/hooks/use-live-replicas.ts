import { useEffect } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useAppStatus } from "@/web/lib/states/zustand.states";

/** What a status says about the App's Replicas; other fields change without adding or removing one. */
const replicaKey = (status: AppLiveStatusModel | undefined) =>
    status && `${status.deploymentId}:${status.deploymentStatus}:${status.replicas}:${status.readyReplicas}`;

/**
 * The App's live Replicas, read again half a second after its live status says one came, went or became ready, and
 * every 30 s for one that starts after the last report. A failed read keeps the Replicas shown until the next one.
 */
export function useLiveReplicas(appId: string) {
    const query = useApiQuery(appContracts.listAppReplicas, { params: { appId } }, { refetchInterval: 30_000 });
    const { refetch } = query;

    // react-doctor-disable-next-line react-doctor/effect-needs-cleanup -- the returned cleanup unsubscribes and clears the one pending timer
    useEffect(() => {
        // A burst of status reports asks once.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const unsubscribe = useAppStatus.subscribe((state, previous) => {
            if (replicaKey(state.appStatus.get(appId)) === replicaKey(previous.appStatus.get(appId))) return;
            clearTimeout(timer);
            timer = setTimeout(() => void refetch(), 500);
        });
        return () => {
            unsubscribe();
            clearTimeout(timer);
        };
    }, [appId, refetch]);

    return query;
}
