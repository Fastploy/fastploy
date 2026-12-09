import { useActionState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { ServerActionResult } from "@/shared/model/server-action-error-return.model";
import type { AppVolumeEditModel } from "@/shared/model/volume-edit.model";
import { useApiMutation } from "@/web/lib/api/use-api";
import { saveThrough } from "@/web/lib/api/use-api-form";
import { initialFormState } from "@/web/lib/utils/form.utils";
import { useFileGuardedSave } from "../managed-by-file";

/** A Volume's save through the API, as the `ServerActionResult` the Volume dialogs read. */
function useSaveVolume(appId: string) {
    const save = useApiMutation(appContracts.saveVolume, { problems: "caller" });
    return saveThrough({
        mutateAsync: (body: AppVolumeEditModel & { id?: string | null }) =>
            save.mutateAsync({ params: { appId }, body }),
    });
}

/**
 * A Volume dialog's form action: saves the Volume (a new one without `volumeId`) through the API, asking first when
 * fastploy.yaml sets the App's Volumes.
 */
export function useVolumeSaveAction(appId: string, volumeId?: string) {
    const guarded = useFileGuardedSave(appId);
    const saveVolume = useSaveVolume(appId);
    return useActionState(
        (state: ServerActionResult<unknown, unknown>, payload: AppVolumeEditModel) =>
            guarded(["appVolumes"], () => saveVolume(state, { ...payload, id: volumeId })),
        initialFormState,
    );
}
