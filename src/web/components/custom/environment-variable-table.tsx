import { IconCirclePlusFilled, IconLockFilled, IconTrashFilled } from "@tabler/icons-react";
import { useRef, useState } from "react";
import { type DotenvEntry, parseDotenv, serializeDotenv } from "@/shared/utils/dotenv.utils";
import { Button } from "@/web/components/ui/button";
import { Input } from "@/web/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/web/components/ui/table";
import { nameProblems, valueProblem } from "./environment-variable-table.utils";
import type { ReferenceOption } from "./reference-suggestions.utils";
import { ReferenceValueInput } from "./reference-value-input";

type Row = DotenvEntry & { key: number };

const MASK = "••••••••";

/**
 * The variables as rows of a name and a value, editing the same dotenv text as the Raw view. A row being added keeps
 * its place while its name is empty, though the text has no line for it yet; any other change to the text reads the
 * rows from it again.
 */
export function EnvironmentVariableTable({
    value,
    onChange,
    editable,
    revealed,
    valuesHidden = false,
    lockLabel,
    references = [],
    emptyMessage,
}: {
    value: string;
    onChange?: (value: string) => void;
    editable: boolean;
    /** Every value shows; otherwise each is masked until it is opened. */
    revealed: boolean;
    /** The viewer may only see names: values stay masked and cannot be shown. */
    valuesHidden?: boolean;
    /** Why a name is locked, such as a variable Fastploy generates; undefined for one that is not. */
    lockLabel: (name: string) => string | undefined;
    references?: ReferenceOption[];
    emptyMessage: string;
}) {
    const nextKey = useRef(0);
    const rowsOf = (text: string) => parseDotenv(text).map((entry) => ({ ...entry, key: nextKey.current++ }));
    const [table, setTable] = useState(() => ({ text: value, rows: rowsOf(value) }));
    const [opened, setOpened] = useState<ReadonlySet<number>>(new Set());
    if (table.text !== value) setTable({ text: value, rows: rowsOf(value) });

    const update = (rows: Row[]) => {
        const text = serializeDotenv(rows);
        setTable({ text: text === value ? value : text, rows });
        if (text !== value) onChange?.(text);
    };
    const change = (key: number, entry: Partial<DotenvEntry>) =>
        update(table.rows.map((row) => (row.key === key ? { ...row, ...entry } : row)));
    const add = () => {
        const key = nextKey.current++;
        setOpened(new Set([...opened, key]));
        setTable({ ...table, rows: [...table.rows, { key, name: "", value: "" }] });
    };
    const problems = nameProblems(table.rows.map(({ name }) => name));

    if (table.rows.length === 0 && !editable)
        return (
            <p className="flex min-h-32 items-center justify-center p-6 text-copy-13 text-muted-foreground">
                {emptyMessage}
            </p>
        );
    return (
        <div>
            {table.rows.length > 0 && (
                <Table>
                    <TableHeader>
                        <TableRow className="h-auto hover:bg-transparent">
                            <TableHead className="w-2/5">Name</TableHead>
                            <TableHead>Value</TableHead>
                            {editable && (
                                <TableHead className="w-12">
                                    <span className="sr-only">Actions</span>
                                </TableHead>
                            )}
                        </TableRow>
                    </TableHeader>
                    <TableBody>
                        {table.rows.map((row, index) => (
                            <VariableRow
                                key={row.key}
                                row={row}
                                position={index + 1}
                                editable={editable}
                                shown={!valuesHidden && (revealed || opened.has(row.key))}
                                onOpen={valuesHidden ? undefined : () => setOpened(new Set([...opened, row.key]))}
                                lock={lockLabel(row.name)}
                                problem={problems[index]}
                                references={references}
                                onChange={(entry) => change(row.key, entry)}
                                onRemove={() => update(table.rows.filter(({ key }) => key !== row.key))}
                            />
                        ))}
                    </TableBody>
                </Table>
            )}
            {editable && (
                <div className="flex items-center gap-3 p-3">
                    <Button type="button" variant="outline" size="sm" onClick={add}>
                        <IconCirclePlusFilled /> Add variable
                    </Button>
                    {table.rows.length === 0 && <p className="text-copy-13 text-muted-foreground">{emptyMessage}</p>}
                </div>
            )}
        </div>
    );
}

function VariableRow({
    row,
    position,
    editable,
    shown,
    onOpen,
    lock,
    problem,
    references,
    onChange,
    onRemove,
}: {
    row: Row;
    position: number;
    editable: boolean;
    shown: boolean;
    /** Undefined when the viewer may not see the value. */
    onOpen?: () => void;
    lock?: string;
    problem?: string;
    references: ReferenceOption[];
    onChange: (entry: Partial<DotenvEntry>) => void;
    onRemove: () => void;
}) {
    const label = row.name || `variable ${position}`;
    const unkept = editable ? valueProblem(row.value) : undefined;
    return (
        <TableRow className="h-auto align-top hover:bg-transparent">
            <TableCell className="align-top">
                <div className="flex items-start gap-2">
                    {editable ? (
                        <div className="min-w-0 flex-1 space-y-1">
                            <Input
                                value={row.name}
                                onChange={(event) => onChange({ name: event.target.value })}
                                aria-label={`Name of ${label}`}
                                aria-invalid={Boolean(problem)}
                                placeholder="NAME"
                                autoFocus={!row.name}
                                spellCheck={false}
                                className="font-mono"
                            />
                            {problem && <p className="text-label-12 text-danger">{problem}</p>}
                        </div>
                    ) : (
                        <span className="min-w-0 break-all py-1 font-mono text-copy-13">{row.name}</span>
                    )}
                    {lock && <LockMark label={lock} />}
                </div>
            </TableCell>
            <TableCell className="space-y-1 align-top">
                <ValueCell
                    row={row}
                    label={label}
                    editable={editable}
                    shown={shown}
                    onOpen={onOpen}
                    references={references}
                    onChange={onChange}
                />
                {unkept && <p className="text-label-12 text-danger">{unkept}</p>}
            </TableCell>
            {editable && (
                <TableCell className="align-top">
                    <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${label}`} onClick={onRemove}>
                        <IconTrashFilled />
                    </Button>
                </TableCell>
            )}
        </TableRow>
    );
}

function ValueCell({
    row,
    label,
    editable,
    shown,
    onOpen,
    references,
    onChange,
}: {
    row: Row;
    label: string;
    editable: boolean;
    shown: boolean;
    /** Undefined when the viewer may not see the value. */
    onOpen?: () => void;
    references: ReferenceOption[];
    onChange: (entry: Partial<DotenvEntry>) => void;
}) {
    if (!shown && !onOpen)
        return <span className="block py-1 font-mono text-copy-13 text-muted-foreground">{MASK}</span>;
    if (!shown)
        return (
            <button
                type="button"
                onClick={onOpen}
                aria-label={`Show the value of ${label}`}
                className="w-full rounded-sm py-1 text-left font-mono text-copy-13 text-muted-foreground outline-none hover:text-foreground focus-visible:focus-ring"
            >
                {MASK}
            </button>
        );
    if (!editable)
        return <span className="block whitespace-pre-wrap break-all py-1 font-mono text-copy-13">{row.value}</span>;
    return (
        <ReferenceValueInput
            value={row.value}
            onChange={(value) => onChange({ value })}
            references={references}
            aria-label={`Value of ${label}`}
            placeholder="value"
        />
    );
}

function LockMark({ label }: { label: string }) {
    return (
        <span
            role="img"
            aria-label={label}
            title={label}
            className="flex h-control shrink-0 items-center text-muted-foreground"
        >
            <IconLockFilled className="size-3.5" />
        </span>
    );
}
