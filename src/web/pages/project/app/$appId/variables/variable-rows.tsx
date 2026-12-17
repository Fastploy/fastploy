import {
    IconAdjustmentsFilled as Adjust,
    IconEyeFilled as Eye,
    IconLinkFilled as Linked,
    IconLockFilled as Lock,
    IconFlagFilled as Shared,
} from "@tabler/icons-react";
import { type ReactNode, useState } from "react";
import type { AppVariablesViewModel } from "@/shared/model/env-edit.model";
import { parseDotenv } from "@/shared/utils/dotenv.utils";
import { CopyButton } from "@/web/components/custom/copy-button";
import type { VariableLock } from "@/web/components/custom/environment-variable-editor";
import { IconEyeOffGlyph } from "@/web/components/custom/eye-off-glyph";
import { SearchInput } from "@/web/components/custom/search-input";
import { Button } from "@/web/components/ui/button";
import { variableReference } from "./variable-rows.utils";

const MASK = "••••••••••••";

/**
 * The variables to read, one row each, as the design's panel lists them: the name, then the value masked until it is
 * revealed, or the App or shared variable a reference reads. Editing opens the editor with its Table and Raw views.
 */
export function VariablesBrowse({
    title,
    variables,
    locks = [],
    canEdit,
    onEdit,
    hint,
}: {
    /** The section's heading, such as the App's name. */
    title: string;
    variables: AppVariablesViewModel;
    locks?: VariableLock[];
    canEdit: boolean;
    onEdit: () => void;
    /** A line under the toolbar, such as how references read. */
    hint?: ReactNode;
}) {
    const [filter, setFilter] = useState("");
    const [revealed, setRevealed] = useState(false);
    // Someone who may only read the App sees its variables' names; their values never reach the browser.
    const entries = variables.form
        ? parseDotenv(variables.form.variables)
        : variables.names.map((name) => ({ name, value: undefined }));
    const query = filter.trim().toLowerCase();
    const shown = query ? entries.filter(({ name }) => name.toLowerCase().includes(query)) : entries;
    const lockOf = (name: string) => locks.find(({ names }) => names.includes(name))?.label;
    return (
        <>
            <div className="toolbar">
                <SearchInput
                    value={filter}
                    onChange={(event) => setFilter(event.target.value)}
                    placeholder="Filter variables"
                    aria-label="Filter variables"
                    containerClassName="h-8 min-w-0 max-w-60 flex-1 max-md:max-w-none max-md:basis-full"
                    className="text-xs"
                />
                <span className="ml-auto flex items-center gap-2">
                    {variables.form && entries.length > 0 && (
                        <Button type="button" variant="outline" size="sm" onClick={() => setRevealed(!revealed)}>
                            {revealed ? <IconEyeOffGlyph /> : <Eye />}
                            {revealed ? "Hide values" : "Reveal values"}
                        </Button>
                    )}
                    {canEdit && (
                        <Button type="button" size="sm" onClick={onEdit}>
                            <Adjust /> Edit variables
                        </Button>
                    )}
                </span>
            </div>
            {hint}
            <section className="sp-section" aria-label={`${title} variables`}>
                <h3>
                    <span className="truncate">{title}</span>
                    <span className="muted shrink-0">
                        {entries.length} {entries.length === 1 ? "variable" : "variables"}
                    </span>
                </h3>
                <VariableList
                    entries={shown}
                    empty={entries.length === 0 ? "No variables yet." : `No variable matches “${filter.trim()}”.`}
                    revealed={revealed}
                    lockOf={lockOf}
                />
            </section>
        </>
    );
}

function VariableList({
    entries,
    empty,
    revealed,
    lockOf,
}: {
    entries: { name: string; value?: string }[];
    empty: string;
    revealed: boolean;
    lockOf: (name: string) => string | undefined;
}) {
    if (entries.length === 0) return <p className="text-copy-13 text-muted-foreground">{empty}</p>;
    return (
        <ul className="list-group" aria-label="Variables">
            {entries.map(({ name, value }) => (
                <VariableRow key={name} name={name} value={value} revealed={revealed} lock={lockOf(name)} />
            ))}
        </ul>
    );
}

/** One variable: its name with a lock when Fastploy or fastploy.yaml sets it, its value or reference, and its tools. */
function VariableRow({
    name,
    value,
    revealed,
    lock,
}: {
    name: string;
    /** Undefined for a reader, who sees names only. */
    value?: string;
    revealed: boolean;
    lock?: string;
}) {
    const [open, setOpen] = useState(false);
    const reference = value === undefined ? undefined : variableReference(value);
    const secret = value !== undefined && !reference && value !== "";
    return (
        <li className="var-row">
            <span className="var-key flex items-center gap-2" title={lock}>
                {lock && <Lock aria-label={lock} className="size-3.5 shrink-0 text-tertiary" />}
                <span className="truncate max-md:whitespace-normal max-md:wrap-anywhere">{name}</span>
            </span>
            <VariableValue value={value} reference={reference} shown={revealed || open} />
            <span className="var-tools">
                {secret && (
                    <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-7 text-muted-foreground hover:text-foreground"
                        aria-label={open ? `Hide ${name}` : `Reveal ${name}`}
                        aria-pressed={open}
                        onClick={() => setOpen(!open)}
                    >
                        {open ? <IconEyeOffGlyph /> : <Eye />}
                    </Button>
                )}
                <CopyButton value={name} label={`${name} name`} />
            </span>
        </li>
    );
}

function VariableValue({
    value,
    reference,
    shown,
}: {
    value?: string;
    reference?: { service: string; name: string };
    shown: boolean;
}) {
    if (reference) {
        const shared = reference.service === "environment";
        return (
            <span className="min-w-0">
                <span
                    className="var-ref"
                    title={
                        shared ? "A shared variable of the Environment" : `Updates when ${reference.service} changes`
                    }
                >
                    {shared ? <Shared aria-hidden="true" /> : <Linked aria-hidden="true" />}
                    <span>
                        {reference.service}.{reference.name}
                    </span>
                </span>
            </span>
        );
    }
    if (value === "") return <span className="var-val italic">Empty</span>;
    // A value the page was not sent has nothing to mask.
    if (value === undefined) return <span className="var-val italic">Hidden</span>;
    return <span className="var-val">{shown ? value : MASK}</span>;
}
