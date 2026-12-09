import { useState } from "react";
import type { appContracts } from "@/shared/contracts/app";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Toast } from "@/web/lib/utils/toast.utils";

type RedirectContract = typeof appContracts.startCloudflareConnect | typeof appContracts.startZeeliVaultInstall;

/** Continues connecting at the service's own page; `connecting` stays on until the browser has left. */
export function useConnectRedirect(contract: RedirectContract) {
    const [connecting, setConnecting] = useState(false);
    const start = useApiMutation(contract);
    const connect = async () => {
        setConnecting(true);
        try {
            window.location.assign((await start.mutateAsync({})).url);
        } catch {
            // The mutation showed the problem.
            setConnecting(false);
        }
    };
    return { connecting, connect };
}

type DeleteContract =
    | typeof appContracts.deleteGitConnection
    | typeof appContracts.deleteRegistryConnection
    | typeof appContracts.deleteStorageConnection;

/** Deletes a saved credential once the person confirms what deleting it changes. */
export function useDeleteCredential(
    contract: DeleteContract,
    connection: { id: string; name: string },
    { description, deleted }: { description: string; deleted: string },
) {
    const deleteConnection = useApiMutation(contract, { problems: "caller" });
    return async () => {
        const confirmed = await useConfirmDialog.getState().openConfirmDialog({
            title: `Delete ${connection.name}?`,
            description,
            okButton: "Delete",
        });
        if (confirmed)
            await Toast.fromMutation(
                () => deleteConnection.mutateAsync({ params: { connectionId: connection.id } }),
                deleted,
            );
    };
}
