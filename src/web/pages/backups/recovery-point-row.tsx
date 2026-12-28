import {
    IconDotsFilled as More,
    IconHistory as Restore,
    IconArrowBackUp as RollBack,
    IconPlayerStopFilled as Stop,
    IconCircleCheckFilled as Verify,
} from "@tabler/icons-react";
import type { BackupPolicyRow, PastRetention } from "@/shared/model/backup-policy-row.model";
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
    retentionLabel,
    stopRestoreWords,
} from "./backup-view.utils";
import type { BackupActions } from "./use-backup-actions";

/** One Backup, as the design's `.run` row: when, how big and whether it restores, then what can be done with it. */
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
        <li className="run">
            <span aria-hidden="true" className={cn("run-dot", tone, tone === "info" && "animate-pulse")} />
            <div className="stack-2 min-w-0">
                <span className="when">
                    <span title={formatDateTime(run.createdAt, true)}>{formatDateTime(run.createdAt)}</span>
                    {run.status !== "COMPLETED" && <StatusBadge object="backupRun" status={run.status} size="sm" />}
                    {isSafetyBackup(policy, run) && (
                        <StatusBadge tone="neutral" size="sm">
                            Saved before restore
                        </StatusBadge>
                    )}
                    <PastRetentionBadge policy={policy} reason={run.artifact?.pastRetention} />
                </span>
                {(facts || latestRestore) && (
                    <span className="facts-line">
                        {facts}
                        {latestRestore && (
                            <>
                                {facts && " · "}
                                <RestoreSummary restore={latestRestore} />
                            </>
                        )}
                    </span>
                )}
                <Note>{recoveryPointWait(run)}</Note>
                <Problem>{run.status === "FAILED" ? run.errorMessage : undefined}</Problem>
                <Problem>{latestRestore?.status === "FAILED" ? latestRestore.errorMessage : undefined}</Problem>
                <Problem>{test?.status === "FAILED" ? test.errorMessage : undefined}</Problem>
                <Note>{run.artifact?.restoreBlockedReason}</Note>
            </div>
            {actions && <RowActions policy={policy} run={run} actions={actions} />}
        </li>
    );
}

/** A Backup kept past what its schedule keeps: the badge, then the full reason on hover. */
const PAST_RETENTION: Record<PastRetention, { label: string; reason: string }> = {
    IN_USE: {
        label: "Kept: in use",
        reason: "This one stays while a restore or Test restore uses it, or Undo restore still needs it.",
    },
    TESTED: {
        label: "Kept: newest tested",
        reason: "This one stays as the newest Backup a Test restore passed, so one known-good Backup remains.",
    },
    NEEDED: { label: "Kept: a newer Backup needs it", reason: "This one stays because a newer Backup builds on it." },
    DUE: { label: "Deleted after next Backup", reason: "Nothing keeps this one, so it goes after the next Backup." },
};

/** Says why a schedule shows more Backups than it keeps. */
function PastRetentionBadge({ policy, reason }: { policy: BackupPolicyRow; reason?: PastRetention }) {
    if (!reason) return null;
    const { label, reason: why } = PAST_RETENTION[reason];
    const keeps = retentionLabel(policy);
    return (
        <StatusBadge
            tone="neutral"
            size="sm"
            title={`This schedule ${keeps.charAt(0).toLowerCase()}${keeps.slice(1)}. ${why}`}
        >
            {label}
        </StatusBadge>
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

function Note({ children }: { children?: string | null }) {
    if (!children) return null;
    return <span className="facts-line wrap-anywhere">{children}</span>;
}

/** A failure in full, wrapping inside the row instead of widening it. */
function Problem({ children }: { children?: string | null }) {
    if (!children) return null;
    return <span className="problem">{children}</span>;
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
        <div className="run-actions">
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
                    onClick={Actions.handler(() =>
                        actions.cancel(
                            "restore",
                            cancellableRestore.id,
                            stopRestoreWords(policy.kind, cancellableRestore),
                        ),
                    )}
                />
            )}
            {restorable && (
                <Button
                    variant="outline"
                    size="xs"
                    disabled={restoreDisabled}
                    aria-label={policy.kind === "VOLUME" ? "Restore Volume" : "Restore database"}
                    onClick={Actions.handler(() => actions.restore(policy, artifact))}
                >
                    <Restore /> Restore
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
                <Button variant="ghost" size="icon-xs" aria-label="More Backup actions">
                    <More />
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-56">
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
            size="xs"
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
    return <span aria-hidden="true" className="size-6 shrink-0" />;
}
