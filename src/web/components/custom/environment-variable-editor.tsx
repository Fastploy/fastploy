import { IconPencilFilled as Edit2, IconEyeFilled as Eye, IconLockFilled } from "@tabler/icons-react";
import { lazy, type ReactNode, Suspense, useState } from "react";
import { IconEyeOffGlyph } from "@/web/components/custom/eye-off-glyph";
import { Button } from "@/web/components/ui/button";
import { SegmentedControl, SegmentedControlItem } from "@/web/components/ui/segmented-control";
import { Skeleton } from "@/web/components/ui/skeleton";
import { cn } from "@/web/lib/utils/utils";
import {
    lockedLineNumbers,
    maskEnvironmentFile,
    parseEnvironmentVariableNames,
} from "./environment-variable-editor.utils";
import { EnvironmentVariableTable } from "./environment-variable-table";
import type { ReferenceOption } from "./reference-suggestions.utils";

// CodeMirror is large, so it loads only when an editor renders. The placeholder has the read-only editor's height.
const EnvironmentCodeEditor = lazy(() =>
    import("./environment-code-editor").then((module) => ({ default: module.EnvironmentCodeEditor })),
);

export type VariableLock = { names: string[]; label: string };

type View = "table" | "raw";

/** The view last picked in this browser, so a save, which remounts the editor, or another App keeps it. */
const VIEW_KEY = "fp-variables-view";

function storedView(): View {
    try {
        return window.localStorage.getItem(VIEW_KEY) === "raw" ? "raw" : "table";
    } catch {
        return "table";
    }
}

function storeView(view: View) {
    try {
        window.localStorage.setItem(VIEW_KEY, view);
    } catch {
        // A browser that keeps no storage starts at Table next time.
    }
}

/**
 * Variables as dotenv text, shown as a table of names and values or as the text itself (Raw). Both views edit the same
 * text, so switching never loses an edit.
 */
export function EnvironmentVariableEditor({
    value,
    onChange,
    readOnly = false,
    className,
    emptyMessage = "No variables yet.",
    valuesHidden = false,
    locks = [],
    references,
    actions,
}: {
    value: string;
    onChange?: (value: string) => void;
    readOnly?: boolean;
    className?: string;
    emptyMessage?: string;
    /** The viewer may only see names: values stay masked and cannot be revealed. */
    valuesHidden?: boolean;
    /**
     * Names marked with a lock and why, such as those Fastploy generates or fastploy.yaml sets: their lines carry
     * the lock, and the header says what the lock means without naming them again.
     */
    locks?: VariableLock[];
    /** What `${{` suggests in a value. */
    references?: ReferenceOption[];
    /** More controls in the header, such as importing a file. */
    actions?: ReactNode;
}) {
    const [view, setView] = useState<View>(storedView);
    const [revealed, setRevealed] = useState(false);
    const [editing, setEditing] = useState(false);
    const names = parseEnvironmentVariableNames(value);
    const canEdit = Boolean(onChange) && !readOnly;
    const canReveal = (view === "table" || !editing) && !valuesHidden && Boolean(value.trim());
    const present = new Set(names);
    const shown = locks
        .map(({ names: locked, label }) => ({ label, names: locked.filter((name) => present.has(name)) }))
        .filter(({ names: locked }) => locked.length > 0);

    return (
        <div className="overflow-hidden rounded-lg border bg-input-surface">
            <div className="flex min-h-11 flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
                <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                    <VariableCount count={names.length} />
                    {shown.map(({ label }) => (
                        <LockLegend key={label} label={label} />
                    ))}
                </div>
                <div className="flex flex-wrap items-center gap-1">
                    {actions}
                    <RevealButton
                        shown={canReveal}
                        revealed={revealed}
                        onToggle={() => setRevealed((visible) => !visible)}
                    />
                    <EditButton
                        shown={canEdit && view === "raw"}
                        editing={editing}
                        onToggle={() => setEditing((active) => !active)}
                    />
                    <ViewSwitch
                        view={view}
                        onChange={(next) => {
                            setView(next);
                            storeView(next);
                        }}
                    />
                </div>
            </div>
            {view === "table" ? (
                <EnvironmentVariableTable
                    value={value}
                    onChange={onChange}
                    editable={canEdit}
                    revealed={revealed}
                    valuesHidden={valuesHidden}
                    lockLabel={(name) => shown.find(({ names: locked }) => locked.includes(name))?.label}
                    references={references}
                    emptyMessage={emptyMessage}
                />
            ) : (
                <RawView
                    value={value}
                    onChange={onChange}
                    editing={editing}
                    revealed={revealed}
                    className={className}
                    emptyMessage={emptyMessage}
                    references={references}
                    locks={shown}
                />
            )}
        </div>
    );
}

function ViewSwitch({ view, onChange }: { view: View; onChange: (view: View) => void }) {
    return (
        <SegmentedControl value={view} onValueChange={(next) => onChange(next as View)} aria-label="Show variables as">
            <SegmentedControlItem value="table">Table</SegmentedControlItem>
            <SegmentedControlItem value="raw">Raw</SegmentedControlItem>
        </SegmentedControl>
    );
}

/** The text itself: masked or revealed to read, and in full while it is edited. */
function RawView({
    value,
    onChange,
    editing,
    revealed,
    className,
    emptyMessage,
    references,
    locks,
}: {
    value: string;
    onChange?: (value: string) => void;
    editing: boolean;
    revealed: boolean;
    className?: string;
    emptyMessage: string;
    references?: ReferenceOption[];
    locks: VariableLock[];
}) {
    if (!editing && !value.trim())
        return (
            <div className="flex min-h-32 items-center justify-center p-6 text-center text-sm text-muted-foreground">
                {emptyMessage}
            </div>
        );
    const mode = viewMode(editing, revealed);
    return (
        <div className={cn("min-w-0", className)}>
            <Suspense fallback={<Skeleton className="h-32 rounded-none" />}>
                <EnvironmentCodeEditor
                    key={mode}
                    value={mode === "masked" ? maskEnvironmentFile(value) : value}
                    onChange={onChange}
                    readOnly={!editing}
                    references={references}
                    lockedLines={locks.flatMap(({ names: locked, label }) =>
                        lockedLineNumbers(value, locked).map((line) => ({ line, label })),
                    )}
                />
            </Suspense>
        </div>
    );
}

function viewMode(editing: boolean, revealed: boolean) {
    if (editing) return "editing";
    return revealed ? "revealed" : "masked";
}

function VariableCount({ count }: { count: number }) {
    return (
        <p className="whitespace-nowrap text-xs text-muted-foreground">
            {count} {count === 1 ? "variable" : "variables"}
        </p>
    );
}

function LockLegend({ label }: { label: string }) {
    return (
        <p className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
            <IconLockFilled aria-hidden className="size-3.5 shrink-0" />
            <span className="truncate">{label}</span>
        </p>
    );
}

function RevealButton({ shown, revealed, onToggle }: { shown: boolean; revealed: boolean; onToggle: () => void }) {
    if (!shown) return null;
    return (
        <Button type="button" variant="ghost" size="sm" onClick={onToggle}>
            {revealed ? <IconEyeOffGlyph /> : <Eye />}
            {revealed ? "Hide values" : "Reveal values"}
        </Button>
    );
}

function EditButton({ shown, editing, onToggle }: { shown: boolean; editing: boolean; onToggle: () => void }) {
    if (!shown) return null;
    return (
        <Button type="button" variant="ghost" size="sm" onClick={onToggle}>
            <Edit2 /> {editing ? "Done editing" : "Edit variables"}
        </Button>
    );
}
