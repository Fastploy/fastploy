import { IconFileCodeFilled } from "@tabler/icons-react";
import { createContext, type ReactNode, useContext, useMemo, useState } from "react";
import type { ApiClient } from "@/shared/api/client";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { ServerActionResult } from "@/shared/model/server-action-error-return.model";
import type { StackAppMembershipModel } from "@/shared/model/stack.model";
import { stackPath } from "@/shared/utils/dashboard-paths.utils";
import type { VariableLock } from "@/web/components/custom/environment-variable-editor";
import { Button } from "@/web/components/ui/button";
import { DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/web/components/ui/dialog";
import { Link } from "@/web/components/ui/link";
import { Popover, PopoverContent, PopoverTrigger } from "@/web/components/ui/popover";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useApiContext } from "@/web/lib/api/api-provider";
import { useDialogContext } from "@/web/lib/states/dialog-context";
import { useDialog } from "@/web/lib/states/zustand.states";
import { cn } from "@/web/lib/utils/utils";
import { toastFileProposal } from "@/web/pages/project/stack/$stackId/file-proposal-toast";
import { asActionResult } from "./use-app-setting-save";

const NONE: ReadonlySet<string> = new Set();
const ManagedFileContext = createContext<{
    membership?: StackAppMembershipModel;
    managedFields: ReadonlySet<string>;
    overriddenFields: ReadonlySet<string>;
}>({ managedFields: NONE, overriddenFields: NONE });

/** The fastploy.yaml that declares this App, for every card that marks what the file sets. */
export function ManagedFileProvider({
    membership,
    children,
}: {
    membership?: StackAppMembershipModel;
    children: ReactNode;
}) {
    const value = useMemo(
        () => ({
            membership,
            managedFields: membership ? new Set(membership.managedFields) : NONE,
            overriddenFields: membership ? new Set(membership.overriddenFields) : NONE,
        }),
        [membership],
    );
    return <ManagedFileContext.Provider value={value}>{children}</ManagedFileContext.Provider>;
}

/** The App fields and variables (`env.NAME`) fastploy.yaml sets; empty for an App no file declares. */
export function useManagedFields(): ReadonlySet<string> {
    return useContext(ManagedFileContext).managedFields;
}

const FILE_MARK_LABEL = "In fastploy.yaml";
const FILE_DIFFERS_LABEL = "Differs from fastploy.yaml";

/**
 * The variables fastploy.yaml sets (`env.NAME`), as marks for the variables editor: those it sets, and those saved
 * here since as a temporary override. They stay editable; saving one asks how to keep the change.
 */
export function useFileVariableLocks(): VariableLock[] {
    const managedFields = useManagedFields();
    const { overriddenFields } = useContext(ManagedFileContext);
    const names = (fields: ReadonlySet<string>) =>
        [...fields].filter((field) => field.startsWith("env.")).map((field) => field.slice("env.".length));
    const overridden = names(overriddenFields);
    return [
        { names: names(managedFields).filter((name) => !overriddenFields.has(`env.${name}`)), label: FILE_MARK_LABEL },
        { names: overridden, label: FILE_DIFFERS_LABEL },
    ];
}

/**
 * A mark beside a field label or section title when fastploy.yaml sets any of these fields, and "Differs from
 * fastploy.yaml" once one was saved here as a temporary override; nothing for fields the file leaves alone.
 */
export function FileMark({ fields, className }: { fields: string[]; className?: string }) {
    const { membership, managedFields, overriddenFields } = useContext(ManagedFileContext);
    if (!membership || !fields.some((field) => managedFields.has(field))) return null;
    return (
        <span className={cn("inline-flex shrink-0 items-center gap-2 align-middle", className)}>
            <Tooltip delayDuration={200}>
                <TooltipTrigger asChild>
                    <span
                        role="img"
                        aria-label={FILE_MARK_LABEL}
                        className="inline-flex size-4 items-center justify-center text-muted-foreground"
                    >
                        <IconFileCodeFilled aria-hidden="true" className="size-3.5" />
                    </span>
                </TooltipTrigger>
                <TooltipContent>In fastploy.yaml of Stack {membership.stackName}</TooltipContent>
            </Tooltip>
            {fields.some((field) => overriddenFields.has(field)) && (
                <StatusBadge tone="warning" size="sm">
                    {FILE_DIFFERS_LABEL}
                </StatusBadge>
            )}
        </span>
    );
}

/** How a person keeps a change to a field fastploy.yaml sets. */
type FileSaveChoice = "pull-request" | "override" | "remove";

const SAVE_CHOICES: { value: FileSaveChoice; title: string; description: string }[] = [
    {
        value: "pull-request",
        title: "Save and open a pull request",
        description: "Saves now and opens a pull request that writes the change to fastploy.yaml.",
    },
    {
        value: "override",
        title: "Save as a temporary override",
        description: "Saves now. The next apply of fastploy.yaml puts the file's value back.",
    },
    {
        value: "remove",
        title: "Stop managing it in the file",
        description: "Saves now and opens a pull request that removes it from fastploy.yaml.",
    },
];

const MERGED: Record<Exclude<FileSaveChoice, "override">, string> = {
    "pull-request": "Merging it writes the change to fastploy.yaml.",
    remove: "Merging it removes the setting from fastploy.yaml, so it stays as set here.",
};

/** Asks how to keep a change to fields fastploy.yaml sets; closes with the choice, or nothing on Cancel. */
function FileSaveDialog({ stackName }: { stackName: string }) {
    const { closeDialog } = useDialogContext();
    const [choice, setChoice] = useState<FileSaveChoice>("pull-request");
    return (
        <>
            <DialogHeader>
                <DialogTitle>This setting is in fastploy.yaml</DialogTitle>
                <DialogDescription>
                    Stack {stackName} sets it in fastploy.yaml. Choose how to keep your change.
                </DialogDescription>
            </DialogHeader>
            <DialogBody>
                <fieldset className="space-y-2">
                    <legend className="sr-only">How to keep the change</legend>
                    {SAVE_CHOICES.map((option) => (
                        <label
                            key={option.value}
                            className={cn(
                                "block cursor-pointer rounded-lg border p-3 transition-colors duration-fast hover:bg-surface-hover has-[:focus-visible]:shadow-ring-hover",
                                choice === option.value && "border-foreground/40 bg-surface-hover shadow-ring-selected",
                            )}
                        >
                            <input
                                type="radio"
                                name="file-save-choice"
                                value={option.value}
                                checked={choice === option.value}
                                onChange={() => setChoice(option.value)}
                                className="sr-only"
                            />
                            <span className="block text-label-14 text-foreground">{option.title}</span>
                            <span className="mt-1 block text-copy-13 text-muted-foreground">{option.description}</span>
                        </label>
                    ))}
                </fieldset>
            </DialogBody>
            <DialogFooter>
                <Button variant="outline" onClick={() => closeDialog()}>
                    Cancel
                </Button>
                <Button onClick={() => closeDialog(choice)}>Save</Button>
            </DialogFooter>
        </>
    );
}

const isChoice = (value: unknown): value is FileSaveChoice => SAVE_CHOICES.some((option) => option.value === value);

/** Saves of one App's file fields that share one question, one override and one pull request. */
type SaveBatch = {
    fields: Set<string>;
    choice: Promise<FileSaveChoice | undefined>;
    override?: Promise<ServerActionResult<unknown, unknown>>;
    members: number;
    saved: string[];
};

/** The batch still asking, per App: a Save bar saving several cards joins all of them to one question. */
const askingBatches = new Map<string, SaveBatch>();

function joinBatch(appId: string, stackName: string, fields: string[]): SaveBatch {
    let batch = askingBatches.get(appId);
    if (!batch) {
        const choice = useDialog
            .getState()
            .openDialog(<FileSaveDialog stackName={stackName} />, { maxWidth: "560px" })
            .then((value) => (isChoice(value) ? value : undefined))
            .finally(() => askingBatches.delete(appId));
        batch = { fields: new Set(), choice, members: 0, saved: [] };
        askingBatches.set(appId, batch);
    }
    for (const field of fields) batch.fields.add(field);
    batch.members++;
    return batch;
}

/** The last save of a batch to finish writes every field the batch saved to the file in one pull request. */
function finishBatch(api: ApiClient, appId: string, batch: SaveBatch, choice: FileSaveChoice, saved: string[]) {
    batch.saved.push(...saved);
    if (--batch.members > 0 || choice === "override" || batch.saved.length === 0) return;
    const body = {
        fields: [...new Set(batch.saved)],
        mode: choice === "remove" ? ("remove" as const) : ("write" as const),
    };
    void asActionResult(() => api.call(appContracts.proposeFileChanges, { params: { appId }, body })).then((result) =>
        toastFileProposal(result, MERGED[choice]),
    );
}

/**
 * A card's save, guarded for fields fastploy.yaml sets: `guarded(fields, save)` saves straight away when none of
 * `fields` is in the file. Otherwise it asks how to keep the change, records the fields as overridden so the save
 * goes through, saves, and for a pull request writes the change to (or removes it from) the file. Saves made
 * while the question is open, such as every card of one Save bar, share the question, the override and the pull
 * request. Cancel saves nothing and answers with an empty result, which a form shows as no error.
 */
export function useFileGuardedSave(appId: string) {
    const { membership, managedFields } = useContext(ManagedFileContext);
    const { client } = useApiContext();
    return async <TErrors, TData>(
        fields: string[],
        save: () => Promise<ServerActionResult<TErrors, TData>>,
    ): Promise<ServerActionResult<TErrors, TData>> => {
        const managed = [...new Set(fields)].filter((field) => managedFields.has(field));
        if (!membership || managed.length === 0) return save();
        const batch = joinBatch(appId, membership.stackName, managed);
        const choice = await batch.choice;
        if (!choice) return new ServerActionResult<TErrors, TData>("");
        batch.override ??= asActionResult(() =>
            client.call(appContracts.overrideFileFields, { params: { appId }, body: { fields: [...batch.fields] } }),
        );
        const override = await batch.override;
        if (override.status !== "success") {
            finishBatch(client, appId, batch, choice, []);
            return new ServerActionResult<TErrors, TData>("error", undefined, override.message);
        }
        const result = await save();
        finishBatch(client, appId, batch, choice, result.status === "success" ? managed : []);
        return result;
    };
}

/**
 * A save through the API behind the same guard as `useFileGuardedSave`: it runs once the person chose to override
 * the file's fields, and rejects as the save did. Undefined when they cancelled.
 */
export function useFileGuardedMutation(appId: string) {
    const guarded = useFileGuardedSave(appId);
    return async <T,>(fields: string[], save: () => Promise<T>): Promise<T | undefined> => {
        const outcome: { ran?: true; saved?: T; failure?: unknown } = {};
        const result = await guarded(fields, async () => {
            outcome.ran = true;
            try {
                outcome.saved = await save();
                return new ServerActionResult<undefined, undefined>("success");
            } catch (error) {
                outcome.failure = error;
                return new ServerActionResult<undefined, undefined>("error");
            }
        });
        if (outcome.failure !== undefined) throw outcome.failure;
        // The file's fields could not be overridden, so nothing was saved.
        if (!outcome.ran && result.status === "error") throw new ApiProblem(409, { detail: result.message });
        return outcome.saved;
    };
}

/** The header chip of an App a fastploy.yaml declares, with where to change what the file sets. */
export function FileChip() {
    const { membership, overriddenFields } = useContext(ManagedFileContext);
    if (!membership) return null;
    const planHref = stackPath({ ...membership, tab: "plan" });
    const fileHref = membership.fileUrl ?? stackPath({ ...membership, tab: "file" });
    return (
        <Popover>
            <PopoverTrigger asChild>
                <button type="button" className="rounded-chip outline-none focus-visible:focus-ring">
                    <StatusBadge tone={overriddenFields.size > 0 ? "warning" : "outline"} icon={<IconFileCodeFilled />}>
                        fastploy.yaml · {membership.stackName}
                    </StatusBadge>
                </button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-auto max-w-80 space-y-2 p-3 text-copy-13">
                <p>
                    Marked fields come from this file. Change them here, then open a pull request or keep a temporary
                    override.
                </p>
                {overriddenFields.size > 0 && (
                    <p className="text-warning">
                        {overriddenFields.size === 1
                            ? "1 setting differs from the file"
                            : `${overriddenFields.size} settings differ from the file`}{" "}
                        until it applies again.
                    </p>
                )}
                <p className="flex gap-3">
                    <Link href={stackPath(membership)} className="underline underline-offset-2">
                        Open Stack
                    </Link>
                    <a
                        href={fileHref}
                        {...(membership.fileUrl ? { target: "_blank", rel: "noopener noreferrer" } : {})}
                        className="underline underline-offset-2"
                    >
                        Open fastploy.yaml
                    </a>
                    <Link href={planHref} className="underline underline-offset-2">
                        Open plan
                    </Link>
                </p>
            </PopoverContent>
        </Popover>
    );
}
