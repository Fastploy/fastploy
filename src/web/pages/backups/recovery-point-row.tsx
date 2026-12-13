import {
    IconDots as More,
    IconRotate as Restore,
    IconArrowBackUp as RollBack,
    IconPlayerStop as Stop,
    IconCircleCheck as Verify,
} from "@tabler/icons-react";
import type { BackupPolicyRow } from "@/shared/model/backup-policy-row.model";
import { describeStatus } from "@/shared/status/registry";
import { restoredData } from "@/shared/utils/restored-data.utils";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { Button } from "@/web/components/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { ListRow } from "@/web/components/ui/list-row";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { Actions } from "@/web/lib/utils/actions.utils";
import { cn } from "@/web/lib/utils/utils";
import {
    type BackupRunRow,
    isActiveStatus,
    isQueuedOrRunning,
    isSafetyBackup,
    latestTest,
    recoveryPointActions,
    recoveryPointFacts,
    recoveryPointWait,
} from "./backup-view.utils";
import type { BackupActions } from "./use-backup-actions";

const DOT_CLASS = {
    success: "bg-success",
    destructive: "bg-danger",
    info: "bg-info animate-pulse",
    warning: "bg-warning",
    neutral: "bg-muted-foreground",
} as const;

/** One Backup: when, how big and whether it restores, plus what can be done with it. */
export function RecoveryPointRow({
    policy,
    run,
    actions,
}: {
    policy: BackupPolicyRow;
    run: BackupRunRow;
    actions?: BackupActions;
}) {
    const { formatDateTime } = useDateFormat();
    const { tone } = describeStatus("backupRun", run.status);
    const facts = recoveryPointFacts(run).join(" · ");
    const latestRestore = run.artifact?.restores[0];
    const test = latestTest(run);
    return (
        <ListRow density="comfortable" className="items-start">
            <span aria-hidden="true" className={cn("mt-2 size-2 shrink-0 rounded-full", DOT_CLASS[tone])} />
            <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                    <span className="text-heading-14" title={formatDateTime(run.createdAt, true)}>
                        {formatDateTime(run.createdAt)}
                    </span>
                    {run.status !== "COMPLETED" && <StatusBadge object="backupRun" status={run.status} size="sm" />}
                    {isSafetyBackup(policy, run) && (
                        <StatusBadge tone="neutral" size="sm">
                            Saved before restore
                        </StatusBadge>
                    )}
                </div>
                <p className="text-copy-13 text-muted-foreground">
                    {facts}
                    {latestRestore && (
                        <>
                            {facts && " · "}
                            <RestoreSummary restore={latestRestore} />
                        </>
                    )}
                </p>
                <Waiting>{recoveryPointWait(run)}</Waiting>
                <Problem>{run.status === "FAILED" ? run.errorMessage : undefined}</Problem>
                <Problem>{latestRestore?.status === "FAILED" ? latestRestore.errorMessage : undefined}</Problem>
                <Problem>{test?.status === "FAILED" ? test.errorMessage : undefined}</Problem>
                {run.artifact?.restoreBlockedReason && (
                    <p className="text-copy-13 text-muted-foreground">{run.artifact.restoreBlockedReason}</p>
                )}
            </div>
            {actions && <RowActions policy={policy} run={run} actions={actions} />}
        </ListRow>
    );
}

/** Where a restore to the latest data replayed to. */
const RECOVERED_TO = {
    STOP: "when the restore stopped the database",
    ARCHIVE: "the newest data its Backups can restore",
} as const;

/** The latest restore of the Backup, and for a Continuous PostgreSQL one the point its data reaches. */
function RestoreSummary({ restore }: { restore: NonNullable<BackupRunRow["artifact"]>["restores"][number] }) {
    const { formatDateTime } = useDateFormat();
    const into = restore.newDatabaseName;
    if (isActiveStatus(restore.status)) {
        if (!into) return "Restoring…";
        return restore.status === "PREPARING" ? `Deploying ${into} to restore into…` : `Restoring into ${into}…`;
    }
    const { until, lastWrite } = restoredData(restore);
    const point = [
        until && `data as of ${formatDateTime(until, true)}`,
        restore.recoveredTo && RECOVERED_TO[restore.recoveredTo],
        lastWrite && `last written ${formatDateTime(lastWrite, true)}`,
    ].filter(Boolean);
    return (
        <>
            {describeStatus("restoreRun", restore.status).label}
            {into && ` into ${into}`} <RelativeTime at={restore.createdAt} />
            {point.map((part) => `, ${part}`).join("")}
        </>
    );
}

function Waiting({ children }: { children?: string }) {
    if (!children) return null;
    return <p className="wrap-anywhere text-copy-13 text-muted-foreground">{children}</p>;
}

/** A failure in full, wrapping inside the row instead of widening it. */
function Problem({ children }: { children?: string | null }) {
    if (!children) return null;
    return <p className="wrap-anywhere text-copy-13 text-danger">{children}</p>;
}

function RowActions({ policy, run, actions }: { policy: BackupPolicyRow; run: BackupRunRow; actions: BackupActions }) {
    if (isQueuedOrRunning(run.status))
        return (
            <CancelButton
                label="Cancel backup"
                disabled={actions.busy}
                onClick={Actions.handler(() => actions.cancel("backup", run.id))}
            />
        );
    const artifact = run.artifact;
    if (!artifact || run.status !== "COMPLETED") return null;
    const { activeVerification, cancellableRestore, recovering, restoreDisabled, rollback, restorable, testable } =
        recoveryPointActions(policy, artifact, actions.busy);
    return (
        <div className="flex shrink-0 items-center gap-1">
            {activeVerification && (
                <CancelButton
                    label="Cancel test restore"
                    disabled={actions.busy}
                    onClick={Actions.handler(() => actions.cancel("verification", activeVerification.id))}
                />
            )}
            {cancellableRestore && (
                <CancelButton
                    label="Cancel restore"
                    disabled={actions.busy}
                    onClick={Actions.handler(() => actions.cancel("restore", cancellableRestore.id))}
                />
            )}
            {restorable && (
                <Button
                    variant="outline"
                    size="sm"
                    disabled={restoreDisabled}
                    aria-label={policy.kind === "VOLUME" ? "Restore Volume" : "Restore database"}
                    onClick={Actions.handler(() => actions.restore(policy, artifact))}
                >
                    <Restore /> <span className="hidden md:inline">Restore</span>
                </Button>
            )}
            <RecoveryMenu
                verify={
                    testable
                        ? { disabled: recovering, run: Actions.handler(() => actions.verify(artifact.id)) }
                        : undefined
                }
                rollback={
                    rollback && { disabled: restoreDisabled, run: Actions.handler(() => actions.rollback(rollback.id)) }
                }
            />
        </div>
    );
}

type MenuAction = { disabled: boolean; run: () => void };

/** A Test restore of a Backup, and undoing the restore taken from it, when either applies. */
function RecoveryMenu({ verify, rollback }: { verify?: MenuAction; rollback?: MenuAction }) {
    if (!verify && !rollback) return <MenuSlot />;
    return (
        <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" aria-label="More Backup actions">
                    <More />
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
                {verify && (
                    <DropdownMenuItem disabled={verify.disabled} onSelect={verify.run}>
                        <Verify /> Test restore
                    </DropdownMenuItem>
                )}
                {rollback && (
                    <DropdownMenuItem disabled={rollback.disabled} onSelect={rollback.run}>
                        <RollBack /> Undo restore
                    </DropdownMenuItem>
                )}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

function CancelButton({ label, disabled, onClick }: { label: string; disabled: boolean; onClick: () => void }) {
    return (
        <Button
            variant="ghost"
            size="sm"
            className="text-danger"
            disabled={disabled}
            onClick={onClick}
            aria-label={label}
        >
            <Stop /> Cancel
        </Button>
    );
}

/** Keeps buttons in one column when a row has no ⋯ menu. */
function MenuSlot() {
    return <span aria-hidden="true" className="size-8 shrink-0" />;
}
