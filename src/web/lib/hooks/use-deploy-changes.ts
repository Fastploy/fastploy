import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import type { KeyPrefix } from "@/shared/api/keys";
import { useAppStatus } from "@/web/lib/states/zustand.states";

/** Every App's latest Deployment and its status, in one string that changes when any of them does. */
const deploySignature = (state: ReturnType<typeof useAppStatus.getState>) =>
    [...state.appStatus.values()]
        .map(({ appId, deploymentId, deploymentStatus }) => `${appId}:${deploymentId ?? ""}:${deploymentStatus}`)
        .sort()
        .join("|");

/**
 * Reads the given queries again whenever a Deployment starts or changes status anywhere in the Organization, as the
 * App live status stream (AppLiveStatusProvider) reports it. Lists of Deployments have no room of their own, so this
 * keeps them live without polling. Pass a constant list, so the effect does not run on every render.
 */
export function useDeployChanges(prefixes: readonly KeyPrefix[]) {
    const queryClient = useQueryClient();
    const signature = useAppStatus(deploySignature);
    const seen = useRef(signature);
    useEffect(() => {
        if (seen.current === signature) return;
        // The stream's first report says what the page already read.
        const first = seen.current === "";
        seen.current = signature;
        if (first) return;
        for (const queryKey of prefixes) void queryClient.invalidateQueries({ queryKey });
    }, [signature, queryClient, prefixes]);
}
