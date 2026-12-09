import { toast } from "sonner";
import { ErrorActionResult, type ServerActionResult } from "@/shared/model/server-action-error-return.model";
import { presentFailure } from "@/web/lib/api/problem-ui";

class ExpectedActionError<TValidationData, TReturnType> extends Error {
    constructor(readonly result: ServerActionResult<TValidationData, TReturnType>) {
        super(result.message ?? "Something failed on our side. Try again.");
    }
}

type ToastAction = { label: string; onClick: () => void };

function successAction<TResult>(
    result: TResult,
    options?: { undo?: () => void; action?: (result: TResult) => ToastAction | undefined },
): ToastAction | undefined {
    if (options?.action) return options.action(result);
    const undo = options?.undo;
    return undo ? { label: "Undo", onClick: () => undo() } : undefined;
}

export const Toast = {
    async fromAction<TReturnType, TValidationData = never>(
        action: () => Promise<ServerActionResult<TValidationData, TReturnType>>,
        defaultSuccessMessage = "Done",
        defaultLoadingMessage = "Working…",
        options?: {
            /** Offers an Undo on the success toast, instead of asking for confirmation up front. */
            undo?: () => void;
            /** A next step on the success toast, built from the result, like Deploy after an import. */
            action?: (result: ServerActionResult<TValidationData, TReturnType>) => ToastAction | undefined;
        },
    ) {
        return new Promise<ServerActionResult<TValidationData, TReturnType>>((resolve) => {
            toast.promise(
                async () => {
                    const retVal = await action();
                    if (!retVal || (retVal as ServerActionResult<TValidationData, TReturnType>).status !== "success") {
                        throw new ExpectedActionError(
                            retVal ??
                                ({
                                    status: "error",
                                    message: "Something failed on our side. Try again.",
                                } as ServerActionResult<TValidationData, TReturnType>),
                        );
                    }
                    return retVal;
                },
                {
                    loading: defaultLoadingMessage,
                    success: (result: ServerActionResult<TValidationData, TReturnType>) => {
                        resolve(result);
                        const message = result.message ?? defaultSuccessMessage;
                        const action = successAction(result, options);
                        return action ? { message, action } : { message };
                    },
                    error: (error) => {
                        const result =
                            error instanceof ExpectedActionError
                                ? error.result
                                : new ErrorActionResult<TValidationData>(
                                      undefined,
                                      "Could not complete the request. Try again.",
                                  );
                        resolve(result);
                        return result.message ?? "Could not complete the request. Try again.";
                    },
                },
            );
        });
    },
    /**
     * `fromAction` for a change through the API: loading, then the success message or the problem's own words. Use a
     * mutation made with `{ problems: "caller" }`, so its problem shows once. Answers the data, or undefined after a
     * problem.
     */
    async fromMutation<T>(
        run: () => Promise<T>,
        /** The success toast's words, or what the answer says, as an App created with its deploy started. */
        successMessage: string | ((result: T) => string) = "Done",
        loadingMessage = "Working…",
        options?: { action?: (result: T) => ToastAction | undefined },
    ): Promise<T | undefined> {
        return new Promise<T | undefined>((resolve) => {
            toast.promise(run, {
                loading: loadingMessage,
                success: (result: T) => {
                    resolve(result);
                    const action = options?.action?.(result);
                    const message = typeof successMessage === "function" ? successMessage(result) : successMessage;
                    return action ? { message, action } : { message };
                },
                error: (error: unknown) => {
                    resolve(undefined);
                    return presentFailure(error).summary;
                },
            });
        });
    },
};
