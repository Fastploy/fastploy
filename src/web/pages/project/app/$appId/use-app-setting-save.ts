import type { InputOf, OutputOf } from "@/shared/api/client";
import type { Contract } from "@/shared/api/contract";
import { type KeyPrefix, keys } from "@/shared/api/keys";
import { appContracts } from "@/shared/contracts/app";
import type { ServerActionResult } from "@/shared/model/server-action-error-return.model";
import { useApiMutation } from "@/web/lib/api/use-api";
import { saveThrough } from "@/web/lib/api/use-api-form";

/** A contract that saves one of an App's settings: the App in the path, the setting as the body. */
type AppSettingContract = Contract & { params: { shape: { appId: unknown } } };

/**
 * What a saved setting shows in: the App, its settings and the canvas around them. The rest of what it covers, such as
 * usage and Deployments, is read again without holding Save up.
 */
function showsSetting(queryKey: KeyPrefix) {
    const id = String(queryKey[2]);
    // A key ends with its query.
    const path = JSON.stringify(queryKey.slice(0, -1));
    return [
        keys.prefix(appContracts.getApp, { appId: id }),
        keys.prefix(appContracts.getAppSettings, { appId: id }),
        keys.prefix(appContracts.getProjectCanvas, { projectId: id }),
    ].some((shown) => JSON.stringify(shown) === path);
}

/**
 * Saves one of the App's settings through the API, answering as the settings cards and `useFileGuardedSave` read a
 * save: success with what the API answered, or the problem's summary with its field errors.
 */
export function useAppSettingSave<C extends AppSettingContract>(contract: C, appId: string) {
    const mutation = useApiMutation(contract, { problems: "caller", waitsFor: showsSetting });
    const save = saveThrough({
        mutateAsync: (body: unknown) => mutation.mutateAsync({ params: { appId }, body } as unknown as InputOf<C>),
    });
    return (values: unknown) => save(null, values) as Promise<ServerActionResult<unknown, OutputOf<C>>>;
}

/** A call through the API as the `ServerActionResult` `useFileGuardedSave` and `Toast.fromAction` read. */
export function asActionResult<T>(call: () => Promise<T>) {
    return saveThrough({ mutateAsync: call })(null, undefined);
}
