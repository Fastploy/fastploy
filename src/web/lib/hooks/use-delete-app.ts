import { appContracts } from "@/shared/contracts/app";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useDeploymentActivity } from "@/web/lib/states/zustand.states";

/** The Apps this page deleted, or asked to. IDs are never used again, so they only leave when a deletion fails. */
const deletedHere = new Set<string>();

/** Whether the person deleted the App on this page, so nothing has to tell them it is gone. */
export const wasDeletedHere = (appId: string) => deletedHere.has(appId);

/**
 * Deletes an App and forgets its Deployments' progress; a refused one rejects. It counts as deleted from the start, as
 * the canvas reads again without the App before the deletion answers.
 */
export function useDeleteApp() {
    const removeActivitiesForApp = useDeploymentActivity((state) => state.removeActivitiesForApp);
    const deletion = useApiMutation(appContracts.deleteApp, { problems: "caller" });
    return async (appId: string) => {
        deletedHere.add(appId);
        try {
            await deletion.mutateAsync({ params: { appId } });
        } catch (error) {
            deletedHere.delete(appId);
            throw error;
        }
        removeActivitiesForApp(appId);
    };
}
