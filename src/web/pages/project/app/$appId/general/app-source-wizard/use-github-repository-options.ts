import { useCallback, useEffect } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { GitHubRepositoryViewModel } from "@/shared/model/github-app.model";
import { useApiContext } from "@/web/lib/api/api-provider";
import { useAsyncOptions } from "@/web/lib/hooks/use-async-options";
import { Actions } from "@/web/lib/utils/actions.utils";
import { asActionResult } from "../../use-app-setting-save";

export function useGitHubRepositoryOptions({
    appId,
    installationId,
    active,
}: {
    appId: string;
    installationId: string | null | undefined;
    active: boolean;
}) {
    const { client } = useApiContext();
    const options = useAsyncOptions<GitHubRepositoryViewModel>("Repositories could not be loaded.");
    const { load } = options;
    const reload = useCallback(
        async (selectedInstallation = installationId) => {
            if (!selectedInstallation) return false;
            return (
                (await load(() =>
                    Actions.run(() =>
                        asActionResult(() =>
                            client.call(appContracts.listAppGitHubRepositories, {
                                params: { appId },
                                query: { installationId: selectedInstallation },
                            }),
                        ),
                    ),
                )) !== undefined
            );
        },
        [appId, client, installationId, load],
    );
    useEffect(() => {
        if (active && installationId && options.state.items.length === 0) void reload();
    }, [active, installationId, options.state.items.length, reload]);
    return { ...options, reload };
}
