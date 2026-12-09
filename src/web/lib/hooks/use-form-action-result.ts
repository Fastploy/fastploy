import { useEffect, useEffectEvent } from "react";
import type { UseFormReturn } from "react-hook-form";
import type { ZodObject, z } from "zod";
import type { ServerActionResult } from "@/shared/model/server-action-error-return.model";
import { FormUtils } from "@/web/lib/utils/form.utils";

export function useFormActionResult<TSchema extends ZodObject>(
    state: ServerActionResult<z.output<TSchema>, unknown>,
    form: Pick<UseFormReturn<z.input<TSchema>, unknown, z.output<TSchema>>, "clearErrors" | "setError">,
    onSuccess: () => void,
) {
    const handleSuccess = useEffectEvent(onSuccess);
    useEffect(() => {
        if (state.status === "success") {
            handleSuccess();
        }
        FormUtils.mapValidationErrorsToForm<TSchema>(state, form);
    }, [state, form]);
}
