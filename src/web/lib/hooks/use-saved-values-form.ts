import { useEffect, useRef } from "react";
import { type FieldValues, type Path, type UseFormProps, type UseFormReturn, useForm } from "react-hook-form";

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

type Sync<T> = {
    /** The saved values this form last followed, as JSON. */
    followed: string;
    /** The values the form last compared against, as this hook set them, as JSON. */
    applied: string;
    submitCount: number;
    /** The saved values when the last save started. */
    atSave: T;
    /** What the last save stored for the fields it changed, until their saved values move. */
    written: Map<string, unknown>;
};

/**
 * Moves the form to `target` as what it compares against. A field being edited keeps its edit, and counts as unsaved
 * only while it differs from `target`.
 */
function follow<T extends FieldValues>(form: UseFormReturn<T, unknown, unknown>, target: T) {
    const edited = Object.keys(form.formState.dirtyFields) as Path<T>[];
    form.reset(target, { keepDirtyValues: true });
    for (const name of edited) form.setValue(name, form.getValues(name), { shouldDirty: true });
}

/** The fields a save changed: what it stored differs from what was saved when it started. */
function writtenBy<T extends FieldValues>(stored: T, atSave: T) {
    return new Map(Object.entries(stored).filter(([name, value]) => !same(value, atSave[name])));
}

/**
 * A settings form over values saved on the server. When they change, such as after a refresh, a live update or a
 * staged change discarded from Review, the form follows them; a field the person is still editing keeps its edit.
 * After a save, a field it changed shows what it stored until a refresh brings it, and every other field the newest
 * saved value, even one that changed elsewhere while the save ran. Discard always returns to those values.
 */
export function useSavedValuesForm<T extends FieldValues, TContext = unknown, TTransformed = T>(
    saved: T,
    props?: Omit<UseFormProps<T, TContext, TTransformed>, "defaultValues" | "values">,
) {
    const form = useForm<T, TContext, TTransformed>({
        ...props,
        defaultValues: saved as UseFormProps<T>["defaultValues"],
    });
    const { submitCount, defaultValues } = form.formState;
    // Each render builds `saved` anew, so it is compared by content.
    const content = JSON.stringify(saved);
    const defaults = JSON.stringify(defaultValues);
    const sync = useRef<Sync<T>>({
        followed: content,
        applied: content,
        submitCount,
        atSave: saved,
        written: new Map(),
    });
    useEffect(() => {
        const state = sync.current;
        if (submitCount !== state.submitCount) {
            state.submitCount = submitCount;
            state.atSave = saved;
        }
        // The card reset the form after a save: it compares against what the save stored.
        const savedByCard = defaults !== state.applied;
        if (savedByCard) state.written = writtenBy(JSON.parse(defaults) as T, state.atSave);
        else if (content === state.followed) return;
        // Once the saved value of a field the save wrote moves, a refresh has brought the save, or something newer: it
        // shows. Compared with the value when the save started, as a field holds what was typed, such as "2" for 2.
        for (const name of state.written.keys()) if (!same(saved[name], state.atSave[name])) state.written.delete(name);
        state.followed = content;
        const target = { ...saved, ...Object.fromEntries(state.written) } as T;
        follow(form as unknown as UseFormReturn<T, unknown, unknown>, target);
        state.applied = JSON.stringify(target);
    }, [form, content, defaults, submitCount, saved]);
    return form;
}
