import type { InputOf, OutputOf } from "@/shared/api/client";
import type { Contract } from "@/shared/api/contract";
import type { ServerActionResult } from "@/shared/model/server-action-error-return.model";
import { useApiMutation } from "@/web/lib/api/use-api";
import { saveThrough } from "@/web/lib/api/use-api-form";

/** A contract that saves one of an App's settings: the App in the path, the setting as the body. */
type AppSettingContract = Contract & { params: { shape: { appId: unknown } } };

/**
 * Saves one of the App's settings through the API, answering as the settings cards and `useFileGuardedSave` read a
 * save: success with what the API answered, or the problem's summary with its field errors.
 */
export function useAppSettingSave<C extends AppSettingContract>(contract: C, appId: string) {
    const mutation = useApiMutation(contract, { problems: "caller" });
    const save = saveThrough({
        mutateAsync: (body: unknown) => mutation.mutateAsync({ params: { appId }, body } as unknown as InputOf<C>),
    });
    return (values: unknown) => save(null, values) as Promise<ServerActionResult<unknown, OutputOf<C>>>;
}

/** A call through the API as the `ServerActionResult` `useFileGuardedSave` and `Toast.fromAction` read. */
export function asActionResult<T>(call: () => Promise<T>) {
    return saveThrough({ mutateAsync: call })(null, undefined);
}
