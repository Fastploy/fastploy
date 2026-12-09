import type { Path, UseFormReturn } from "react-hook-form";
import type { ZodObject, z } from "zod";
import type { ServerActionResult } from "@/shared/model/server-action-error-return.model";
export const FormUtils = {
    mapValidationErrorsToForm<T extends ZodObject, TReturnData = unknown>(
        state: ServerActionResult<z.infer<T>, TReturnData>,
        form: Pick<UseFormReturn<z.input<T>, unknown, z.output<T>>, "clearErrors" | "setError">,
    ) {
        form.clearErrors();
        if (state?.errors) {
            for (const [key, value] of Object.entries(state.errors)) {
                if (!Array.isArray(value) || value.length === 0) {
                    continue;
                }
                form.setError(key as Path<z.input<T>>, {
                    type: "manual",
                    message: value.join(", "),
                });
            }
        }
    },
};

export const initialFormState: ServerActionResult<unknown, undefined> = { status: "", message: undefined };
