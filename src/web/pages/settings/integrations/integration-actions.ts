import { useState } from "react";
import type { OutputOf } from "@/shared/api/client";
import { appContracts } from "@/shared/contracts/app";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Toast } from "@/web/lib/utils/toast.utils";

/** Continues connecting at the service's own page; `connecting` stays on until the browser has left. */
function useRedirect(start: () => Promise<{ url: string }>) {
    const [connecting, setConnecting] = useState(false);
    const connect = async () => {
        setConnecting(true);
        try {
            window.location.assign((await start()).url);
        } catch {
            // The mutation showed the problem.
            setConnecting(false);
        }
    };
    return { connecting, connect };
}

export function useZeeliVaultInstall() {
    const start = useApiMutation(appContracts.startZeeliVaultInstall);
    return useRedirect(() => start.mutateAsync({}));
}

/** `returnTo`: the dashboard path Cloudflare's consent comes back to, Integrations without one. */
export function useCloudflareConnect(returnTo?: string) {
    const start = useApiMutation(appContracts.startCloudflareConnect);
    return useRedirect(() => start.mutateAsync({ body: { returnTo } }));
}

type DeleteContract =
    | typeof appContracts.deleteGitConnection
    | typeof appContracts.deleteRegistryConnection
    | typeof appContracts.deleteStorageConnection;

/**
 * Deletes a saved credential once the person confirms what deleting it changes. `deleted` may read the answer, such
 * as a token Cloudflare kept.
 */
export function useDeleteCredential<C extends DeleteContract>(
    contract: C,
    connection: { id: string; name: string },
    { description, deleted }: { description: string; deleted: string | ((result: OutputOf<C>) => string) },
) {
    const deleteConnection = useApiMutation<DeleteContract>(contract, { problems: "caller" });
    return async () => {
        const confirmed = await useConfirmDialog.getState().openConfirmDialog({
            title: `Delete ${connection.name}?`,
            description,
            okButton: "Delete",
        });
        if (confirmed)
            await Toast.fromMutation(
                () => deleteConnection.mutateAsync({ params: { connectionId: connection.id } }) as Promise<OutputOf<C>>,
                deleted,
            );
    };
}
