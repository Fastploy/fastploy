import { type ReactNode, useActionState, useEffect, useId, useState } from "react";
import type { FieldValues, UseFormReturn } from "react-hook-form";
import { toast } from "sonner";
import type { ServerActionResult } from "@/shared/model/server-action-error-return.model";
import { type FieldId, savedNoticeOf } from "@/shared/settings/field-behaviour";
import { ActionForm } from "@/web/components/custom/action-form";
import { type SavedNotice, useSettingsFormGroup } from "@/web/components/custom/settings-form-group";
import { UnsavedChangesFooter } from "@/web/components/custom/unsaved-changes-footer";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/web/components/ui/card";
import { Form } from "@/web/components/ui/form";
import { type FormMutation, saveThrough } from "@/web/lib/api/use-api-form";
import { useFormActionResult } from "@/web/lib/hooks/use-form-action-result";
import { FormUtils, initialFormState } from "@/web/lib/utils/form.utils";
import { resetAfterSave, snapshotValues } from "./settings-form-card.utils";

type Save<TOutput, TSaved> = (
    state: ServerActionResult<unknown, TSaved>,
    values: TOutput,
) => Promise<ServerActionResult<unknown, TSaved>>;

type CardProps<TValues extends FieldValues, TOutput, TSaved> = {
    /** None for the only card of a tab named like it; a field label inside then names the form. */
    title?: ReactNode;
    /** One short sentence at most; leave it out when the title says enough. */
    description?: ReactNode;
    form: UseFormReturn<TValues, unknown, TOutput>;
    save: Save<TOutput, TSaved>;
    saved: string;
    /** The success toast's second line; by default what `fields` say about when they take effect. */
    savedDescription?: string;
    /** The App settings fields the card saves. */
    fields?: readonly FieldId[];
    /** A next step offered on the success toast, such as deploying what was just saved. */
    savedAction?: { label: string; onClick: () => void };
    /**
     * The values the form continues from after a save, given the values it sent and what the save returned. Edits
     * made while the save ran stay on top as unsaved changes.
     */
    afterSave?: (values: TValues, saved: TSaved | undefined) => TValues;
    editable?: boolean;
    contentClassName?: string;
    children: ReactNode;
};

/** A `save` function, or a save through the API (`useApiForm`) as `mutation`. */
type SettingsFormCardProps<TValues extends FieldValues, TOutput, TSaved> = Omit<
    CardProps<TValues, TOutput, TSaved>,
    "save"
> &
    ({ save: Save<TOutput, TSaved>; mutation?: never } | { mutation: FormMutation<TOutput, TSaved>; save?: never });

type SaveOutcome<TValues, TSaved> = { result: ServerActionResult<unknown, TSaved>; sent?: TValues };

/**
 * A settings card that saves its form through a `save` function or an API mutation. Inside a `SettingsFormGroup` it saves with
 * the group's one bar; on its own it shows Save only while dirty.
 */
export function SettingsFormCard<TValues extends FieldValues, TOutput, TSaved = unknown>({
    save,
    mutation,
    fields,
    savedDescription = fields && savedNoticeOf(fields),
    ...rest
}: SettingsFormCardProps<TValues, TOutput, TSaved>) {
    // A mutation answers as a `save` result does, so both kinds of save share the card's behaviour.
    const send = save ?? (saveThrough(mutation as FormMutation<TOutput, TSaved>) as Save<TOutput, TSaved>);
    const props = { ...rest, savedDescription };
    return useSettingsFormGroup() ? <GroupedCard {...props} save={send} /> : <StandaloneCard {...props} save={send} />;
}

function CardTop({ title, description }: { title?: ReactNode; description?: ReactNode }) {
    if (title === undefined && !description) return null;
    return (
        <CardHeader>
            {title !== undefined && <CardTitle>{title}</CardTitle>}
            {description && <CardDescription>{description}</CardDescription>}
        </CardHeader>
    );
}

function StandaloneCard<TValues extends FieldValues, TOutput, TSaved>({
    title,
    description,
    form,
    save,
    saved,
    savedDescription,
    savedAction,
    afterSave = (values) => values,
    editable = true,
    contentClassName = "space-y-4",
    children,
}: CardProps<TValues, TOutput, TSaved>) {
    // Each save carries the form values it sent, so its answer applies to those and not to later edits.
    const [outcome, formAction] = useActionState<SaveOutcome<TValues, TSaved>, { values: TOutput; sent: TValues }>(
        async (previous, { values, sent }) => ({ result: await save(previous.result, values), sent }),
        { result: initialFormState },
    );
    const state = outcome.result;
    // The hook is typed per Zod schema; this card is generic over the form values instead.
    useFormActionResult(state, form as unknown as Parameters<typeof useFormActionResult>[1], () => {
        if (outcome.sent) resetAfterSave(form, outcome.sent, afterSave(outcome.sent, state.data));
        toast.success(saved, { description: savedDescription, action: savedAction });
    });

    return (
        <Card>
            <CardTop title={title} description={description} />
            <ActionForm form={form} action={(values) => formAction({ values, sent: snapshotValues(form.getValues()) })}>
                <CardContent className={contentClassName}>{children}</CardContent>
                {editable && (
                    <UnsavedChangesFooter
                        dirty={form.formState.isDirty}
                        onDiscard={() => form.reset()}
                        error={state.status === "error" ? state.message : undefined}
                    />
                )}
            </ActionForm>
        </Card>
    );
}

/** Changed fields, counted per top-level field; a dirty form counts at least one. */
function countChangedFields(isDirty: boolean, dirtyFields: object) {
    return isDirty ? Math.max(1, Object.keys(dirtyFields).length) : 0;
}

function GroupedCard<TValues extends FieldValues, TOutput, TSaved>({
    title,
    description,
    form,
    save,
    saved,
    savedDescription,
    savedAction,
    afterSave = (values) => values,
    editable = true,
    contentClassName = "space-y-4",
    children,
}: CardProps<TValues, TOutput, TSaved>) {
    const group = useSettingsFormGroup();
    const id = useId();
    const [error, setError] = useState<string>();
    const { isDirty, dirtyFields } = form.formState;
    const dirty = editable ? countChangedFields(isDirty, dirtyFields) : 0;

    const apply = ({ result, sent }: Required<SaveOutcome<TValues, TSaved>>): SavedNotice | undefined => {
        FormUtils.mapValidationErrorsToForm(result, form as unknown as Parameters<typeof useFormActionResult>[1]);
        if (result.status !== "success") {
            setError(result.message);
            return undefined;
        }
        setError(undefined);
        // As a card on its own does through useFormActionResult: a save may change what any query shows.
        resetAfterSave(form, sent, afterSave(sent, result.data));
        return { title: saved, description: savedDescription, action: savedAction };
    };
    const submit = async () => {
        let outcome: Required<SaveOutcome<TValues, TSaved>> | undefined;
        await form.handleSubmit(async (values) => {
            const sent = snapshotValues(form.getValues());
            outcome = { result: await save(initialFormState, values), sent };
        })();
        // Reset only once handleSubmit is done: it writes its own form state after the callback.
        return outcome && apply(outcome);
    };
    const discard = () => {
        setError(undefined);
        form.reset();
    };

    // Re-registered on every render, so the group always calls this render's save and sees its count.
    useEffect(() => group?.set(id, { dirty, submit, discard }));
    useEffect(() => () => group?.set(id, undefined), [group, id]);

    return (
        <Card>
            <CardTop title={title} description={description} />
            <Form {...form}>
                {/* react-doctor-disable-next-line react-doctor/no-prevent-default -- Enter saves the whole settings group client-side: each card validates with react-hook-form and Zod before its save runs */}
                <form
                    onSubmit={(event) => {
                        // A dialog's form inside the card bubbles its submit here through the React tree.
                        if (event.target !== event.currentTarget) return;
                        event.preventDefault();
                        group?.save();
                    }}
                >
                    <CardContent className={contentClassName}>{children}</CardContent>
                    {error && (
                        <CardFooter data-settings-error className="text-copy-13 text-danger">
                            {error}
                        </CardFooter>
                    )}
                </form>
            </Form>
        </Card>
    );
}
