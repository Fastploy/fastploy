import { IconPencil as Edit2, IconEye as Eye, IconEyeOff as EyeOff, IconLock } from "@tabler/icons-react";
import { lazy, Suspense, useState } from "react";
import { Button } from "@/web/components/ui/button";
import { Skeleton } from "@/web/components/ui/skeleton";
import { cn } from "@/web/lib/utils/utils";
import {
    lockedLineNumbers,
    maskEnvironmentFile,
    parseEnvironmentVariableNames,
} from "./environment-variable-editor.utils";

// CodeMirror is large, so it loads only when an editor renders. The placeholder has the read-only editor's height.
const EnvironmentCodeEditor = lazy(() =>
    import("./environment-code-editor").then((module) => ({ default: module.EnvironmentCodeEditor })),
);

export type VariableLock = { names: string[]; label: string };

export function EnvironmentVariableEditor({
    value,
    onChange,
    readOnly = false,
    className,
    emptyMessage = "No variables yet.",
    valuesHidden = false,
    locks = [],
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
}) {
    const [revealed, setRevealed] = useState(false);
    const [editing, setEditing] = useState(false);
    const names = parseEnvironmentVariableNames(value);
    const canEdit = Boolean(onChange) && !readOnly;
    const mode = viewMode(editing, revealed);
    const displayedValue = mode === "masked" ? maskEnvironmentFile(value) : value;
    const canReveal = !editing && !valuesHidden && Boolean(value.trim());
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
                    <RevealButton
                        shown={canReveal}
                        revealed={revealed}
                        onToggle={() => setRevealed((visible) => !visible)}
                    />
                    <EditButton shown={canEdit} editing={editing} onToggle={() => setEditing((active) => !active)} />
                </div>
            </div>
            {editing || value.trim() ? (
                <div className={cn("min-w-0", className)}>
                    <Suspense fallback={<Skeleton className="h-32 rounded-none" />}>
                        <EnvironmentCodeEditor
                            key={mode}
                            value={displayedValue}
                            onChange={onChange}
                            readOnly={!editing}
                            lockedLines={shown.flatMap(({ names: locked, label }) =>
                                lockedLineNumbers(value, locked).map((line) => ({ line, label })),
                            )}
                        />
                    </Suspense>
                </div>
            ) : (
                <div className="flex min-h-32 items-center justify-center p-6 text-center text-sm text-muted-foreground">
                    {emptyMessage}
                </div>
            )}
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
            <IconLock aria-hidden className="size-3.5 shrink-0" />
            <span className="truncate">{label}</span>
        </p>
    );
}

function RevealButton({ shown, revealed, onToggle }: { shown: boolean; revealed: boolean; onToggle: () => void }) {
    if (!shown) return null;
    return (
        <Button type="button" variant="ghost" size="sm" onClick={onToggle}>
            {revealed ? <EyeOff /> : <Eye />}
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
