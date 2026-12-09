import { useCallback, useEffect, useRef, useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { GitHubInstallationHealthModel } from "@/shared/model/github-app.model";
import { useApiMutation } from "@/web/lib/api/use-api";

/** The installations as GitHub says they are, asked again whenever the page comes back into view. */
export function useGitHubInstallations(initial: GitHubInstallationHealthModel[]) {
    const [installations, setInstallations] = useState(initial);
    const [refreshing, setRefreshing] = useState(false);
    const pending = useRef(false);
    const { mutateAsync: check } = useApiMutation(appContracts.refreshGitHubInstallations);
    const refresh = useCallback(async () => {
        if (pending.current) return;
        pending.current = true;
        setRefreshing(true);
        try {
            setInstallations(await check({}));
        } catch {
            setInstallations((current) => current.map((item) => ({ ...item, connectionStatus: "unverified" })));
        } finally {
            pending.current = false;
            setRefreshing(false);
        }
    }, [check]);
    useEffect(() => {
        void refresh();
        const onVisible = () => {
            if (document.visibilityState === "visible") void refresh();
        };
        window.addEventListener("focus", onVisible);
        document.addEventListener("visibilitychange", onVisible);
        return () => {
            window.removeEventListener("focus", onVisible);
            document.removeEventListener("visibilitychange", onVisible);
        };
    }, [refresh]);
    return { installations, refreshing, refresh };
}
