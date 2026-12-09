import type { InputOf } from "@/shared/api/client";
import type { Contract } from "@/shared/api/contract";
import { useApiMutation } from "@/web/lib/api/use-api";
import { Toast } from "@/web/lib/utils/toast.utils";

/**
 * One console change through the API, shown as a toast: loading, then `success` or the problem's own words. Answers
 * what the change answered, or undefined after a problem. The console's reads refresh on success.
 */
export function useOperatorChange<C extends Contract>(contract: C) {
    const mutation = useApiMutation(contract, { problems: "caller" });
    return (input: InputOf<C>, success: string, loading?: string) =>
        Toast.fromMutation(() => mutation.mutateAsync(input), success, loading);
}
