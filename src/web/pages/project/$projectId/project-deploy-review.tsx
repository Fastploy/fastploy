import { IconArrowRight, IconChevronDown, IconX } from "@tabler/icons-react";
import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { PendingAppChange } from "@/shared/contracts/app/projects";
import type { StagedChange } from "@/shared/model/staged-change.model";
import { Button } from "@/web/components/ui/button";
import { Checkbox } from "@/web/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/web/components/ui/collapsible";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@/web/components/ui/dialog";
import { Loader } from "@/web/components/ui/loader";
import { useApiContext } from "@/web/lib/api/api-provider";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { deployable } from "./project-deploy-bar.utils";

type Details = Record<string, StagedChange[]>;

/** Discarding every App's changes at once. */
const ALL_APPS = "*";

const KIND_TEXT: Record<StagedChange["kind"], string> = { added: "Added", changed: "Changed", removed: "Removed" };

/**
 * Each pending App's changes as old → new values, loaded when Review opens, and Discard for one change or all of an
 * App's. Discarding saves what the running Deployment has, so the App leaves the bar once nothing else differs.
 */
export function useStagedChanges(projectId: string, environmentId: string) {
    const { client } = useApiContext();
    const discardChanges = useApiMutation(appContracts.discardStagedChanges, { problems: "caller" });
    const [details, setDetails] = useState<Details>();
    const [discarding, setDiscarding] = useState<string>();

    const load = (appIds: string[]) => {
        setDetails(undefined);
        void Actions.reported(
            client.call(appContracts.listStagedChanges, { params: { projectId }, query: { environmentId, appIds } }),
        )
            .then(setDetails)
            .catch(() => setDetails({}));
    };

    const discard = async (app: PendingAppChange, change?: StagedChange) => {
        const targets = change ? [change] : (details?.[app.appId] ?? []).filter(({ discardable }) => discardable);
        if (discarding || targets.length === 0) return;
        if (targets.some(({ destructive }) => destructive) && !(await confirmDestructive(app, change))) return;
        setDiscarding(change ? `${app.appId}:${change.key}` : app.appId);
        try {
            const remaining = await Toast.fromMutation(
                () =>
                    discardChanges.mutateAsync({
                        params: { appId: app.appId },
                        body: { keys: change && [change.key] },
                    }),
                change ? "Change discarded" : "Changes discarded",
                "Discarding…",
            );
            if (remaining) setDetails((current) => ({ ...current, [app.appId]: remaining }));
        } finally {
            setDiscarding(undefined);
        }
    };

    /** Every change of the Apps that were deployed before, after asking: a new App has nothing to go back to. */
    const discardAll = async (apps: PendingAppChange[]) => {
        const targets = apps.filter(({ isNew }) => !isNew);
        if (discarding || targets.length === 0) return;
        const one = targets.length === 1;
        const confirmed = await useConfirmDialog.getState().openConfirmDialog({
            title: one
                ? `Discard every change to ${targets[0].name}?`
                : `Discard the changes to ${targets.length} Apps?`,
            description:
                "Each App goes back to what its running Deployment has. What was added since is deleted, with any data it holds.",
            okButton: "Discard",
            destructive: true,
        });
        if (!confirmed) return;
        setDiscarding(ALL_APPS);
        try {
            await Toast.fromMutation(
                () =>
                    Promise.all(
                        targets.map(({ appId }) => discardChanges.mutateAsync({ params: { appId }, body: {} })),
                    ),
                "Changes discarded",
                "Discarding…",
            );
        } finally {
            setDiscarding(undefined);
        }
    };

    return { details, discarding, load, discard, discardAll };
}

/** Deleting what was added since, such as a Volume with its data, is asked first. */
function confirmDestructive(app: PendingAppChange, change?: StagedChange) {
    return useConfirmDialog.getState().openConfirmDialog({
        title: change ? `Discard ${change.label}?` : `Discard every change to ${app.name}?`,
        description: "What was added since the last deploy is deleted, with any data it holds.",
        okButton: "Discard",
        destructive: true,
    });
}

type ReviewProps = {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    changes: PendingAppChange[];
    excluded: ReadonlySet<string>;
    setExcluded: (update: (current: ReadonlySet<string>) => ReadonlySet<string>) => void;
    pending: boolean;
    onDeploy: () => void;
    staged: ReturnType<typeof useStagedChanges>;
};

export function ReviewChangesDialog({
    open,
    onOpenChange,
    changes,
    excluded,
    setExcluded,
    pending,
    onDeploy,
    staged,
}: ReviewProps) {
    const selectedCount = deployable(changes, excluded).length;
    const toggle = (appId: string, checked: boolean) =>
        setExcluded((current) => {
            const next = new Set(current);
            if (checked) next.delete(appId);
            else next.add(appId);
            return next;
        });
    return (
        <Dialog
            open={open}
            onOpenChange={(next) => {
                if (!pending) onOpenChange(next);
            }}
        >
            <DialogContent size="lg">
                <DialogHeader>
                    <DialogTitle>Deploy changes</DialogTitle>
                    <DialogDescription>Domains and public access are already live.</DialogDescription>
                </DialogHeader>
                <DialogBody className="space-y-3">
                    {changes.map((change) => (
                        <ReviewApp
                            key={change.appId}
                            change={change}
                            details={staged.details?.[change.appId]}
                            loading={!staged.details}
                            selected={!excluded.has(change.appId) && !change.problem}
                            disabled={pending}
                            discarding={staged.discarding}
                            onToggle={(checked) => toggle(change.appId, checked)}
                            onDiscard={(item) => void staged.discard(change, item)}
                        />
                    ))}
                </DialogBody>
                <DialogFooter>
                    <Button variant="outline" disabled={pending} onClick={() => onOpenChange(false)}>
                        Cancel
                    </Button>
                    <Button variant="brand" disabled={pending || !selectedCount} onClick={onDeploy}>
                        {pending && <Loader />}Deploy {selectedCount} {selectedCount === 1 ? "App" : "Apps"}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

/** One App's card: whether it deploys, what changed, and Discard for all of it. */
function ReviewApp({
    change,
    details,
    loading,
    selected,
    disabled,
    discarding,
    onToggle,
    onDiscard,
}: {
    change: PendingAppChange;
    details?: StagedChange[];
    loading: boolean;
    selected: boolean;
    disabled: boolean;
    discarding?: string;
    onToggle: (checked: boolean) => void;
    onDiscard: (change?: StagedChange) => void;
}) {
    const id = `deploy-${change.appId}`;
    const canDiscardAll = !!details?.some(({ discardable }) => discardable);
    // A new App is all new, and the summary covers changes without details, such as a failed last deploy.
    const expandable = !change.isNew && (loading || !!details?.length);
    return (
        <Collapsible defaultOpen className="rounded-lg border">
            <div className="flex items-start gap-3 p-4">
                <Checkbox
                    id={id}
                    checked={selected}
                    disabled={disabled || !!change.problem}
                    onCheckedChange={(checked) => onToggle(checked === true)}
                />
                <label htmlFor={id} className="min-w-0 flex-1 wrap-anywhere">
                    <span className="block text-heading-14">{change.name}</span>
                    {change.problem ? (
                        <span className="text-copy-13 text-danger-text">Can't deploy: {change.problem}</span>
                    ) : (
                        <span className="text-copy-13 text-muted-foreground">{change.changes.join(" · ")}</span>
                    )}
                </label>
                {canDiscardAll && (
                    <Button variant="ghost" size="sm" disabled={disabled || !!discarding} onClick={() => onDiscard()}>
                        {discarding === change.appId && <Loader />}
                        Discard all
                    </Button>
                )}
                {expandable && (
                    <CollapsibleTrigger asChild>
                        <Button
                            variant="ghost"
                            size="icon"
                            aria-label={`Show changes to ${change.name}`}
                            className="[&[data-state=open]>svg]:rotate-180"
                        >
                            <IconChevronDown className="transition-transform duration-fast" />
                        </Button>
                    </CollapsibleTrigger>
                )}
            </div>
            {expandable && (
                <CollapsibleContent className="border-t px-4 py-2">
                    <ChangeList
                        appId={change.appId}
                        details={details ?? []}
                        loading={loading}
                        disabled={disabled || !!discarding}
                        discarding={discarding}
                        onDiscard={onDiscard}
                    />
                </CollapsibleContent>
            )}
        </Collapsible>
    );
}

function ChangeList({
    appId,
    details,
    loading,
    disabled,
    discarding,
    onDiscard,
}: {
    appId: string;
    details: StagedChange[];
    loading: boolean;
    disabled: boolean;
    discarding?: string;
    onDiscard: (change: StagedChange) => void;
}) {
    if (loading)
        return (
            <p className="flex items-center gap-2 py-2 text-copy-13 text-muted-foreground" role="status">
                <Loader className="size-4" /> Loading changes…
            </p>
        );
    return (
        <ul className="divide-y">
            {details.map((item) => (
                <StagedChangeRow
                    key={item.key}
                    item={item}
                    disabled={disabled}
                    busy={discarding === `${appId}:${item.key}`}
                    onDiscard={() => onDiscard(item)}
                />
            ))}
        </ul>
    );
}

/** "CPU cap 0.5 CPU → 1 CPU", or what happened when the values stay hidden, and its Discard. */
function StagedChangeRow({
    item,
    disabled,
    busy,
    onDiscard,
}: {
    item: StagedChange;
    disabled: boolean;
    busy: boolean;
    onDiscard: () => void;
}) {
    const shown = item.before !== undefined || item.after !== undefined;
    return (
        <li className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 py-2 text-copy-13">
            <span className="min-w-0 flex-1 basis-40 text-foreground wrap-anywhere">{item.label}</span>
            <span className="flex min-w-0 flex-wrap items-center gap-2 text-muted-foreground wrap-anywhere">
                {shown ? <Values before={item.before} after={item.after} /> : KIND_TEXT[item.kind]}
            </span>
            {item.discardable && (
                <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Discard ${item.label}`}
                    disabled={disabled}
                    onClick={onDiscard}
                >
                    {busy ? <Loader /> : <IconX />}
                </Button>
            )}
        </li>
    );
}

function Values({ before, after }: { before?: string; after?: string }) {
    return (
        <>
            {before !== undefined && <span className="min-w-0 line-through">{before}</span>}
            {before !== undefined && after !== undefined && (
                <>
                    <IconArrowRight className="size-3.5 shrink-0" aria-hidden="true" />
                    <span className="sr-only">to</span>
                </>
            )}
            {after !== undefined && <span className="min-w-0 text-foreground">{after}</span>}
        </>
    );
}
