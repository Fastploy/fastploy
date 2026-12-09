import { IconAlertTriangle } from "@tabler/icons-react";
import type { ReactNode } from "react";
import { describeStatus } from "@/shared/status/registry";
import { enumLabel } from "@/shared/utils/enum-label.utils";
import { CopyButton } from "@/web/components/custom/copy-button";
import EmptyState from "@/web/components/custom/empty-state";
import { Alert } from "@/web/components/ui/alert";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { cn } from "@/web/lib/utils/utils";

/** A platform state as a badge, in the registry's words for every run, deployment and audit outcome the console lists. */
export function StateBadge({ status }: { status: string }) {
    return <StatusBadge object="operator" status={status} />;
}

export function ComputeStatusBadge({ status }: { status: string }) {
    return <StatusBadge object="compute" status={status} />;
}

export function ComputeStatusCounts({ items }: { items: { status: string; count: number }[] }) {
    if (!items.length) return <EmptyState size="sm" title="No Compute connected" />;
    // Several stored states read as one word (every state before connecting is "Setup pending"): one row each.
    const byWord = new Map<string, { status: string; count: number }>();
    for (const { status, count } of items) {
        const label = describeStatus("compute", status).label;
        const row = byWord.get(label);
        byWord.set(label, { status: row?.status ?? status, count: (row?.count ?? 0) + count });
    }
    return (
        <ListRowGroup>
            {[...byWord].map(([label, row]) => (
                <ListRow key={label} className="justify-between">
                    <ComputeStatusBadge status={row.status} />
                    <span className="font-mono text-copy-13 tabular-nums">{row.count}</span>
                </ListRow>
            ))}
        </ListRowGroup>
    );
}

/** A page-level notice: one line and, at most, one action. */
export function ConsoleNotice({ children, action }: { children: ReactNode; action?: ReactNode }) {
    return (
        <Alert variant="warning" className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3">
            <p className="flex min-w-0 items-center gap-2 text-copy-13">
                <IconAlertTriangle aria-hidden="true" className="size-4 shrink-0 text-warning" />
                <span className="min-w-0">{children}</span>
            </p>
            {action}
        </Alert>
    );
}

/** Label/value pairs: the console's read-only detail view, in two columns from `sm`. */
export function DetailList({ children, className }: { children: ReactNode; className?: string }) {
    return <dl className={cn("grid gap-x-8 md:grid-cols-2", className)}>{children}</dl>;
}

export function Detail({ label, value }: { label: string; value: ReactNode }) {
    return (
        <div className="flex min-h-11 min-w-0 items-center justify-between gap-4 border-b py-3">
            <dt className="shrink-0 text-copy-13 text-muted-foreground">{label}</dt>
            <dd
                className={cn(
                    "min-w-0 break-words text-right text-copy-13",
                    typeof value === "number" && "font-mono tabular-nums",
                )}
            >
                {value}
            </dd>
        </div>
    );
}

/** A record ID: monospace, cut short when the column is narrow, with the full value one copy away. */
export function IdValue({ id, label }: { id: string; label: string }) {
    return (
        <span className="inline-flex min-w-0 max-w-full items-center gap-1">
            <span className="truncate font-mono text-copy-13" title={id}>
                {id}
            </span>
            <CopyButton value={id} label={label} className="size-6" />
        </span>
    );
}

/** Actions whose console button has a name: the log uses the same words. */
const AUDIT_ACTION_LABELS: Record<string, string> = {
    "user.suspend": "Suspend account",
    "user.restore": "Restore account",
    "organization.suspend": "Suspend Organization",
    "organization.resume": "Resume Organization",
    "operator.step_up": "Confirm identity with 2FA",
    "operator.step_up.consume": "Use 2FA confirmation",
    "platform.settings.setOpenApiSpecEnabled": "Change the OpenAPI description",
    "platform.settings.cleanupOldTmpFiles": "Clean temporary files",
    "platform.settings.deleteOldAppLogs": "Delete old App logs",
    "platform.settings.updateRegistry": "Restart image storage",
    "platform.settings.purgeRegistryImages": "Delete all stored images",
};

/** A sensitive action is audited when asked for and again when it ends. */
const AUDIT_STAGES: Record<string, string> = { requested: "requested", completed: "completed", failed: "failed" };

/**
 * Audit actions are stored as dotted codes ("platform.settings.setOpenApiSpecEnabled.completed"). Show
 * the words, keep the code one hover away for operators who search by it.
 */
export function AuditAction({ action }: { action: string }) {
    const parts = action.split(".");
    const stage = AUDIT_STAGES[parts.at(-1) ?? ""];
    const base = stage ? parts.slice(0, -1).join(".") : action;
    const label = AUDIT_ACTION_LABELS[base];
    // "settings" only groups codes ("platform.settings.runSystemBackupNow"); it is not part of the words.
    const [scope, ...rest] = base
        .split(".")
        .filter((part, index, parts) => !(part === "settings" && index < parts.length - 1));
    return (
        <span title={action} className="block min-w-0 truncate text-heading-14">
            {!label && rest.length > 0 && <span className="text-muted-foreground">{enumLabel(scope)} · </span>}
            {label ?? sentence(rest.length ? rest : [scope])}
            {stage && <span className="text-muted-foreground"> ({stage})</span>}
        </span>
    );
}

function sentence(codes: string[]) {
    const words = codes
        .join(" ")
        .replace(/([a-z])([A-Z])/g, "$1 $2")
        .replaceAll(/[_-]/g, " ")
        .toLowerCase();
    return words.charAt(0).toUpperCase() + words.slice(1);
}
