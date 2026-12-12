import {
    IconChevronDown as ChevronDown,
    IconDatabase as Database,
    IconDownload as Download,
    IconDeviceSdCard as HardDrive,
    IconDots as More,
    IconPlayerPlay as Play,
    IconTrash as Trash,
} from "@tabler/icons-react";
import { useState } from "react";
import { formatRelativeTime } from "@/shared/format/date";
import type { BackupPolicyRow } from "@/shared/model/backup-policy-row.model";
import { describeStatus } from "@/shared/status/registry";
import { RestoreElsewhereDialog } from "@/web/components/custom/restore-elsewhere-dialog";
import { Button } from "@/web/components/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { ListRowGroup } from "@/web/components/ui/list-row";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { usePagedItems } from "@/web/lib/hooks/use-paged-items";
import { Actions } from "@/web/lib/utils/actions.utils";
import { cn } from "@/web/lib/utils/utils";
import { BACKUP_KIND_LABELS, isActiveStatus, isDatabasePolicy, scheduleSummary } from "./backup-view.utils";
import { RecoveryPointRow } from "./recovery-point-row";
import type { BackupActions } from "./use-backup-actions";

/**
 * One Backup schedule, shaped like a Deployment in an App's timeline: what it protects and how it
 * went at a glance, its Backups once opened.
 */
export function BackupScheduleCard({
    policy,
    actions,
    defaultOpen,
}: {
    policy: BackupPolicyRow;
    /** None for a person who sees these Backups but can't change their App. */
    actions?: BackupActions;
    defaultOpen: boolean;
}) {
    const { formatDate, formatDateTime } = useDateFormat();
    const [open, setOpen] = useState(defaultOpen);
    const Icon = policy.kind === "VOLUME" ? HardDrive : Database;
    return (
        <li
            className={cn(
                "overflow-hidden rounded-xl border bg-card transition-[border-color,box-shadow] duration-base",
                open ? "border-stroke-strong shadow-md" : "hover:border-stroke-strong",
            )}
        >
            <div className="flex items-center gap-2 pr-3">
                <button
                    type="button"
                    onClick={() => setOpen(!open)}
                    aria-expanded={open}
                    aria-label={`${policy.name}, ${policy.appName}`}
                    className="flex min-w-0 flex-1 items-center gap-3 px-4 py-3 text-left outline-none focus-visible:focus-ring-inset"
                >
                    <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-surface-input text-muted-foreground">
                        <Icon className="size-4" aria-hidden="true" />
                    </span>
                    <span className="min-w-0 flex-1">
                        <span className="flex min-w-0 items-center gap-2">
                            <span className="truncate text-heading-14" title={policy.name}>
                                {policy.name}
                            </span>
                            <StatusBadge size="sm">{BACKUP_KIND_LABELS[policy.kind] ?? policy.kind}</StatusBadge>
                            {(policy.keptUntil || !policy.enabled) && (
                                <StatusBadge tone="neutral" size="sm">
                                    {policy.keptUntil ? "Deleted" : "Paused"}
                                </StatusBadge>
                            )}
                        </span>
                        <span
                            className="block truncate text-copy-13 text-muted-foreground"
                            title={`${policy.projectName} / ${policy.appName}`}
                        >
                            {policy.projectName} / {policy.appName}
                            {policy.keptUntil && ` · restorable until ${formatDate(policy.keptUntil)}`}
                            {policy.restorableUpTo && ` · Restorable up to ${formatDateTime(policy.restorableUpTo)}`}
                        </span>
                    </span>
                    <LatestResult policy={policy} />
                    <ChevronDown
                        aria-hidden="true"
                        className={cn(
                            "size-4 shrink-0 text-muted-foreground transition-transform duration-base",
                            open && "rotate-180",
                        )}
                    />
                </button>
                {actions && <ScheduleActions policy={policy} actions={actions} />}
            </div>
            {open && <ScheduleDetails policy={policy} actions={actions} />}
        </li>
    );
}

function ScheduleActions({ policy, actions }: { policy: BackupPolicyRow; actions: BackupActions }) {
    return (
        <>
            {!policy.keptUntil && (
                <Button
                    variant="outline"
                    size="sm"
                    className="shrink-0"
                    disabled={actions.busy}
                    onClick={Actions.handler(() => actions.backUpNow(policy))}
                    aria-label="Back up now"
                >
                    <Play /> <span className="hidden md:inline">Back up now</span>
                </Button>
            )}
            {policy.serverLost && policy.appId && !policy.keptUntil && (
                <RestoreElsewhereDialog appId={policy.appId} appName={policy.appName}>
                    <Button variant="outline" size="sm" className="shrink-0">
                        Restore on another Server
                    </Button>
                </RestoreElsewhereDialog>
            )}
            <ScheduleMenu policy={policy} actions={actions} />
        </>
    );
}

/** The latest run on the right, the way a Deployment shows its status. */
function LatestResult({ policy }: { policy: BackupPolicyRow }) {
    const latest = policy.runs[0];
    if (!latest)
        return <span className="hidden shrink-0 text-label-13 text-muted-foreground md:block">Not run yet</span>;
    const { tone } = describeStatus("backupRun", latest.status);
    const text = isActiveStatus(latest.status)
        ? "Backing up…"
        : `${latest.status === "FAILED" ? "Failed" : "Backed up"} ${formatRelativeTime(latest.createdAt)}`;
    return (
        <span
            className={cn(
                "hidden shrink-0 text-label-13 md:block",
                tone === "destructive" ? "text-danger" : tone === "info" ? "text-info" : "text-muted-foreground",
            )}
        >
            {text}
        </span>
    );
}

function ScheduleMenu({ policy, actions }: { policy: BackupPolicyRow; actions: BackupActions }) {
    return (
        <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" className="shrink-0" aria-label={`More actions for ${policy.name}`}>
                    <More />
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-60">
                {isDatabasePolicy(policy) && (
                    <DropdownMenuItem onSelect={Actions.handler(() => actions.exportRecoveryPackage(policy))}>
                        <Download /> Download recovery package
                    </DropdownMenuItem>
                )}
                {!policy.keptUntil && (
                    <DropdownMenuItem
                        tone="destructive"
                        disabled={actions.busy}
                        onSelect={() => void actions.deleteSchedule(policy)}
                    >
                        <Trash /> Delete schedule
                    </DropdownMenuItem>
                )}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

function ScheduleDetails({ policy, actions }: { policy: BackupPolicyRow; actions?: BackupActions }) {
    const recoveryPoints = usePagedItems(policy.runs);
    const { timeZone } = useDateFormat();
    return (
        <div className="space-y-3 border-t px-4 pb-4 pt-3 animate-in fade-in-0 duration-base">
            <p className="text-copy-13 text-muted-foreground">
                {scheduleSummary(policy, timeZone)} · Stored in {policy.storageName}
            </p>
            {!actions && (
                <p className="text-copy-13 text-muted-foreground">
                    {policy.appId ? `Only people who can change ${policy.appName}` : "Only an admin"} can restore, test
                    or stop these Backups, or download their recovery package.
                </p>
            )}
            {policy.runs.length === 0 ? (
                <p className="text-copy-13 text-muted-foreground">No Backups yet.</p>
            ) : (
                <div>
                    <ListRowGroup aria-label={`Backups of ${policy.name}`}>
                        {recoveryPoints.items.map((run) => (
                            <RecoveryPointRow key={run.id} policy={policy} run={run} actions={actions} />
                        ))}
                    </ListRowGroup>
                    {recoveryPoints.pager}
                </div>
            )}
        </div>
    );
}
