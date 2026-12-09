import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";
import { useAppStatus, useDeploymentActivity } from "../states/zustand.states";

let source: EventSource | undefined;

/** Streams App live status into the stores. EventSource reconnects on its own after a dropped connection. */
export const appLiveStatusService = {
    start() {
        if (source) return;
        source = new EventSource("/api/deployment-status");
        source.onmessage = (event: MessageEvent<string>) => {
            const data = JSON.parse(event.data) as AppLiveStatusModel[] | AppLiveStatusModel;
            const statuses = Array.isArray(data) ? data : [data];
            if (Array.isArray(data)) useAppStatus.getState().setAppStatus(data);
            else useAppStatus.getState().updateAppStatus(data);
            for (const status of statuses) useDeploymentActivity.getState().syncStatus(status);
        };
    },
    stop() {
        source?.close();
        source = undefined;
    },
};
