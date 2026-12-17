import { IconCirclePlusFilled, IconTrashFilled } from "@tabler/icons-react";
import { useState } from "react";
import { Button } from "@/web/components/ui/button";
import { Input } from "@/web/components/ui/input";
import { buildArgsJson } from "./build-args-field.utils";

/** A row's id only keys it, so removing a row keeps focus and typing in the rows after it. */
type BuildArgRow = { id: string; name: string; value: string };

/**
 * Build arguments as name and value rows. Saved arguments never reach the browser, so the rows start empty:
 * blank keeps them, rows replace them all, and Clear saved removes them.
 */
export function BuildArgsField({
    id,
    value,
    onChange,
    disabled,
}: {
    id?: string;
    value: string;
    onChange: (value: string) => void;
    disabled?: boolean;
}) {
    const [rows, setRows] = useState<BuildArgRow[]>([]);
    // Saving or discarding resets the field to blank, and the rows with it.
    if (value === "" && rows.length) setRows([]);
    const change = (next: BuildArgRow[]) => {
        setRows(next);
        onChange(buildArgsJson(next));
    };
    return (
        <div id={id} className="space-y-2">
            {rows.map((row, index) => (
                <div key={row.id} className="flex items-start gap-2">
                    <Input
                        aria-label={`Argument ${index + 1} name`}
                        placeholder="NAME"
                        className="flex-1 font-mono"
                        value={row.name}
                        disabled={disabled}
                        autoComplete="off"
                        spellCheck={false}
                        onChange={(event) => change(rows.with(index, { ...row, name: event.target.value }))}
                    />
                    <Input
                        aria-label={`Argument ${index + 1} value`}
                        placeholder="value"
                        className="flex-1 font-mono"
                        value={row.value}
                        disabled={disabled}
                        autoComplete="off"
                        spellCheck={false}
                        onChange={(event) => change(rows.with(index, { ...row, value: event.target.value }))}
                    />
                    <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={`Remove argument ${index + 1}`}
                        disabled={disabled}
                        onClick={() => change(rows.filter((_, other) => other !== index))}
                    >
                        <IconTrashFilled className="size-4" />
                    </Button>
                </div>
            ))}
            {value === "{}" && (
                <p className="text-copy-13 text-muted-foreground">Saved arguments are removed on save.</p>
            )}
            {!disabled && (
                <div className="flex gap-2">
                    <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => change([...rows, { id: crypto.randomUUID(), name: "", value: "" }])}
                    >
                        <IconCirclePlusFilled className="size-4" />
                        Add argument
                    </Button>
                    {rows.length === 0 && value !== "{}" && (
                        <Button type="button" variant="ghost" size="sm" onClick={() => onChange("{}")}>
                            Clear saved
                        </Button>
                    )}
                </div>
            )}
        </div>
    );
}
