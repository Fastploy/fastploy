import { type ReactNode, useId } from "react";
import type { FieldValues, UseFormReturn } from "react-hook-form";
import { Button } from "@/web/components/ui/button";
import { Form } from "@/web/components/ui/form";
import { Spinner } from "@/web/components/ui/spinner";
import type { ProblemPresentation } from "@/web/lib/api/problem-ui";
import { Actions } from "@/web/lib/utils/actions.utils";
import { cn } from "@/web/lib/utils/utils";

/**
 * One section of a Settings page (the design's `.set-section`): its name and one line on the left, its settings on
 * the right; one column on a narrow screen.
 */
export function SetSection({
    id,
    title,
    description,
    dirty = false,
    wide = false,
    bodyClassName,
    children,
}: {
    id?: string;
    /** The heading, with a count or a help dot beside it when the design has one. */
    title: ReactNode;
    description?: ReactNode;
    /** Unsaved changes: a dot after the heading. */
    dirty?: boolean;
    /** A table or list, 640px wide where a form is 560px. */
    wide?: boolean;
    bodyClassName?: string;
    children: ReactNode;
}) {
    const headingId = id ? `${id}-heading` : undefined;
    return (
        <section id={id} aria-labelledby={headingId} className={cn("set-section", dirty && "dirty")}>
            <header>
                <h2 id={headingId}>{title}</h2>
                {description && <p>{description}</p>}
            </header>
            <div className={cn("set-body", wide && "wide", bodyClassName)}>{children}</div>
        </section>
    );
}

/** A setting on one line: its name and what it does, then its control at the end (the design's `.set-row`). */
export function SetRow({
    label,
    hint,
    children,
    htmlFor,
}: {
    label: ReactNode;
    hint?: ReactNode;
    /** The control: a switch, a segmented control or a button. */
    children?: ReactNode;
    /** The control the name labels, so a click on the name toggles a switch. */
    htmlFor?: string;
}) {
    return (
        <div className="set-row">
            <div className="stack-2">
                {htmlFor ? <label htmlFor={htmlFor}>{label}</label> : <span>{label}</span>}
                {hint && <span>{hint}</span>}
            </div>
            {children}
        </div>
    );
}

/** Cancel and Save, shown only while the section's fields differ from what is saved (the design's `.set-foot`). */
function SetFoot({
    dirty,
    pending,
    problem,
    onCancel,
    formId,
}: {
    /** The form Save submits, which the foot sits after rather than inside. */
    formId: string;
    dirty: boolean;
    pending?: boolean;
    /** Why the last save failed, at the start of the row. */
    problem?: ReactNode;
    onCancel: () => void;
}) {
    if (!dirty && !problem) return null;
    return (
        <div className="set-foot">
            {problem && (
                <span className="note text-danger" role="alert">
                    {problem}
                </span>
            )}
            {dirty && (
                <>
                    <Button type="button" size="sm" variant="ghost" onClick={onCancel} disabled={pending}>
                        Cancel
                    </Button>
                    <Button type="submit" form={formId} size="sm" disabled={pending}>
                        {pending && <Spinner className="size-3.5" />}
                        Save
                    </Button>
                </>
            )}
        </div>
    );
}

/**
 * A section that saves its own fields through the API (`useApiForm`): Save and Cancel appear once a field changes,
 * Enter in a field saves, and a dot after the heading marks the unsaved change. `after` holds settings of the same
 * section that save on their own, such as one that opens a dialog with its own form: they sit outside this form, since
 * a dialog's submit bubbles through its portal to the form around it.
 */
export function SetFormSection<TValues extends FieldValues, TOutput>({
    id,
    title,
    description,
    form,
    save,
    wide,
    after,
    children,
}: {
    id?: string;
    title: ReactNode;
    description?: ReactNode;
    form: UseFormReturn<TValues, unknown, TOutput>;
    save: { submit: () => Promise<void>; isPending: boolean; problem?: ProblemPresentation };
    wide?: boolean;
    after?: ReactNode;
    children: ReactNode;
}) {
    const dirty = form.formState.isDirty;
    const formId = useId();
    return (
        <Form {...form}>
            <SetSection id={id} title={title} description={description} dirty={dirty} wide={wide}>
                <form id={formId} onSubmit={Actions.handler(save.submit)} noValidate className="contents">
                    {children}
                </form>
                {after}
                <SetFoot
                    formId={formId}
                    dirty={dirty}
                    pending={save.isPending}
                    problem={save.problem?.summary}
                    onCancel={() => form.reset()}
                />
            </SetSection>
        </Form>
    );
}

/** A Settings page's head: its title, and a line or an action where the design has one. */
export function SetHead({ title, sub, actions }: { title: string; sub?: ReactNode; actions?: ReactNode }) {
    return (
        <div className="page-head">
            <div className="min-w-0">
                <h1>{title}</h1>
                {sub && <p className="sub block">{sub}</p>}
            </div>
            {actions && <div className="actions">{actions}</div>}
        </div>
    );
}

/** A settings table's header row; the last column, named only for a screen reader, holds each row's controls. */
export function SetTableHead({ columns, last }: { columns: string[]; last: string }) {
    return (
        <thead>
            <tr>
                {columns.map((column) => (
                    <th key={column}>{column}</th>
                ))}
                <th>
                    <span className="sr-only">{last}</span>
                </th>
            </tr>
        </thead>
    );
}
