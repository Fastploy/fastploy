import { useState } from "react";
import type { FieldValues, Path, UseFormReturn } from "react-hook-form";
import type { InputOf, OutputOf } from "@/shared/api/client";
import type { Contract } from "@/shared/api/contract";
import {
    ErrorActionResult,
    ServerActionResult,
    SuccessActionResult,
} from "@/shared/model/server-action-error-return.model";
import { resetAfterSave, snapshotValues } from "@/web/components/custom/settings-form-card.utils";
import { type ProblemPresentation, presentFailure, showFieldErrors } from "./problem-ui";
import { useApiMutation } from "./use-api";

/**
 * A form's save through the API, as `SettingsFormCard`, `ActionForm` and `ActionFormDialog` take it as `mutation`:
 * it sends the form's values, and rejects with the `ApiProblem` the API answered.
 */
export type FormMutation<TValues, TSaved = unknown> = { mutateAsync: (values: TValues) => Promise<TSaved> };

/**
 * A form mutation as the `ServerActionResult` a component that takes `save` reads: success with the saved
 * data, or the problem's summary with its field errors.
 */
export function saveThrough<TValues, TSaved>(mutation: FormMutation<TValues, TSaved>) {
    return async (_state: unknown, values: TValues) => {
        try {
            return new SuccessActionResult(await mutation.mutateAsync(values));
        } catch (error) {
            const presentation = presentFailure(error);
            const errors = presentation.kind === "fields" ? presentation.fieldErrors : undefined;
            return new ErrorActionResult(errors as never, presentation.summary);
        }
    };
}

/**
 * A change through the API as the `ServerActionResult` a caller that takes one reads, such as
 * `useFileGuardedSave` or `Toast.fromAction`: success with the answer and its message, or the problem's summary.
 */
export async function mutationResult<T>(change: () => Promise<T>, message?: (data: T) => string) {
    try {
        const data = await change();
        return new ServerActionResult<unknown, T>("success", data, message?.(data));
    } catch (error) {
        return new ServerActionResult<unknown, T>("error", undefined, presentFailure(error).summary);
    }
}

type ApiFormOptions<C extends Contract, TValues extends FieldValues, TOutput> = {
    form: UseFormReturn<TValues, unknown, TOutput>;
    /** The call's input from the form's validated values, such as `(values) => ({ params, body: values })`. */
    input: (values: TOutput) => InputOf<C>;
    onSuccess?: (data: OutputOf<C>, values: TOutput) => void;
};

/**
 * A react-hook-form saved through the API. `submit` validates, sends, and then either makes the saved values what the
 * form compares against (edits made while it saved stay unsaved) or puts a 422's field errors on the fields and any
 * other problem in `problem`. `mutateAsync` is the same save for `SettingsFormCard`, `ActionForm` and
 * `ActionFormDialog`.
 */
export function useApiForm<C extends Contract, TValues extends FieldValues, TOutput = TValues>(
    contract: C,
    { form, input, onSuccess }: ApiFormOptions<C, TValues, TOutput>,
) {
    const mutation = useApiMutation(contract, { problems: "caller" });
    const [problem, setProblem] = useState<ProblemPresentation>();
    const mutateAsync = async (values: TOutput) => {
        const data = await mutation.mutateAsync(input(values));
        onSuccess?.(data, values);
        return data;
    };
    const submit = form.handleSubmit(async (values) => {
        const sent = snapshotValues(form.getValues());
        setProblem(undefined);
        try {
            await mutateAsync(values);
            resetAfterSave(form, sent, sent);
        } catch (error) {
            const presentation = presentFailure(error);
            const setError = (name: string, fieldError: { type: string; message: string }) =>
                form.setError(name as Path<TValues>, fieldError);
            if (!showFieldErrors(presentation, setError)) setProblem(presentation);
        }
    });
    return { submit, mutateAsync, isPending: mutation.isPending, problem };
}
