import { type ComponentProps, startTransition } from "react";
import type { FieldValues, Path, SubmitErrorHandler, UseFormReturn } from "react-hook-form";
import { toast } from "sonner";
import { Form } from "@/web/components/ui/form";
import { presentFailure, showFieldErrors } from "@/web/lib/api/problem-ui";
import type { FormMutation } from "@/web/lib/api/use-api-form";

/** How the form saves: an `action` function, or a save through the API as `mutation`. */
export type Submit<TOutput> =
    | { action: (values: TOutput) => void | Promise<void>; mutation?: never }
    /** A save through the API (`useApiForm`): a 422 goes under its fields, any other problem in a toast. */
    | { mutation: FormMutation<TOutput>; action?: never };

function mutationAction<TValues extends FieldValues, TOutput>(
    form: UseFormReturn<TValues, unknown, TOutput>,
    mutation: FormMutation<TOutput>,
) {
    return async (values: TOutput) => {
        try {
            await mutation.mutateAsync(values);
        } catch (error) {
            const presentation = presentFailure(error);
            const onField = (name: string, fieldError: { type: string; message: string }) =>
                form.setError(name as Path<TValues>, fieldError);
            if (showFieldErrors(presentation, onField)) return;
            toast.error(presentation.summary, {
                description: presentation.kind === "inline" ? presentation.fix : undefined,
            });
        }
    };
}

export type ActionFormBaseProps<TValues extends FieldValues, TContext, TOutput> = Omit<
    ComponentProps<"form">,
    "action" | "onSubmit" | "onInvalid"
> & {
    form: UseFormReturn<TValues, TContext, TOutput>;
    onInvalid?: SubmitErrorHandler<TValues>;
};

export function ActionForm<TValues extends FieldValues, TContext, TOutput>({
    form,
    action,
    mutation,
    onInvalid,
    children,
    ...props
}: ActionFormBaseProps<TValues, TContext, TOutput> & Submit<TOutput>) {
    const run =
        action ??
        mutationAction(form as unknown as UseFormReturn<TValues, unknown, TOutput>, mutation as FormMutation<TOutput>);
    return (
        <Form {...form}>
            <form
                {...props}
                // React resets the native form after its action. react-hook-form owns the values, and
                // Radix switches, checkboxes, and selects would snap back to their first value.
                onResetCapture={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                }}
                action={() => form.handleSubmit((values) => startTransition(() => run(values)), onInvalid)()}
            >
                {children}
            </form>
        </Form>
    );
}
