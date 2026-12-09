import { useCallback, useEffect } from "react";
import type { ServerActionResult } from "@/shared/model/server-action-error-return.model";
import { Actions } from "@/web/lib/utils/actions.utils";
import { useAsyncOptions } from "./use-async-options";

export function useActionQuery<T>(query: () => Promise<ServerActionResult<unknown, T>>, errorMessage: string) {
    const { state, load, setState } = useAsyncOptions<T>(errorMessage);
    const refresh = useCallback(async () => {
        await load(async () => [await Actions.run(query)]);
    }, [load, query]);
    useEffect(() => {
        setState({ status: "ready", items: [], error: null });
        void refresh();
    }, [refresh, setState]);
    return { state, value: state.items[0], refresh };
}
