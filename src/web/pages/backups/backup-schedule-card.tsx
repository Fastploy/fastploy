import {
    IconChevronDown as ChevronDown,
    IconDownload as Download,
    IconDots as More,
    IconPlayerPlay as Play,
    IconRotate as Restore,
    IconServer2 as ServerIcon,
    IconTrash as Trash,
} from "@tabler/icons-react";
import { useId, useState } from "react";
import { BACKUP_ENGINE_BY_APP_TYPE } from "@/shared/model/backup-policy-edit.model";
import type { BackupPolicyRow } from "@/shared/model/backup-policy-row.model";
import { describeStatus } from "@/shared/status/registry";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { RelativeTime } from "@/web/components/custom/relative-time";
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
import { resolveAppIconSource } from "@/web/lib/utils/app-icon.utils";
import { cn } from "@/web/lib/utils/utils";
import {
    BACKUP_KIND_LABELS,
    describeLastRun,
    isDatabasePolicy,
    latestSize,
    nextRunLabel,
    recoveryPointActions,
    rowSchedule,
    runTicks,
    scheduleSummary,
} from "./backup-view.utils";
import { RecoveryPointRow } from "./recovery-point-row";
import { ScheduleRuns } from "./schedule-runs";
import type { BackupActions } from "./use-backup-actions";

/** What a schedule's row draws its mark and Environment from: its App, when the person may see it. */
export type ScheduleApp = { appType: string; iconSource?: string | null; environment: { name: string } };

/** As many of a schedule's latest Backups as the row draws. */
const TICKS = 14;

/**
 * One Backup schedule as the design's row: what it backs up and where, its latest Backups as ticks, when the last
 * ended, then its size and next run, or its actions under the pointer. It opens to list its Backups.
 */
export function BackupScheduleCard({
    policy,
    actions,
    defaultOpen,
    app,
    environmentName,
}: {
    policy: BackupPolicyRow;
    /** None for a person who sees these Backups but can't change their App. */
    actions?: BackupActions;
    defaultOpen: boolean;
    app?: ScheduleApp;
    environmentName?: string;
}) {
    const [open, setOpen] = useState(defaultOpen);
    const runsId = useId();
    return (
        <li className={cn("bk-item", policy.keptUntil && "deleted")}>
            <div className="bk-sched">
                <button
                    type="button"
                    className="bk-toggle"
                    onClick={() => setOpen(!open)}
                    aria-expanded={open}
                    aria-label={`${policy.name}, ${policy.appName}`}
                    aria-describedby={runsId}
                >
                    <ScheduleMark policy={policy} app={app} />
                    <ScheduleWhat policy={policy} place={environmentName ?? app?.environment.name} />
                    <ScheduleTicks policy={policy} />
                    <LastRun policy={policy} />
                    {/* What the ticks and the time say, in words, for a screen reader. */}
                    <span className="sr-only">
                        <ScheduleRuns id={runsId} lastRun={policy.runs[0]} nextRunAt={policy.nextRunAt} />
                    </span>
                </button>
                <span className="bk-end">
                    <ScheduleRest policy={policy} />
                    {actions && (
                        <span className="bk-acts">
                            <ScheduleActions policy={policy} actions={actions} />
                        </span>
                    )}
                </span>
            </div>
            {open && <ScheduleDetails policy={policy} actions={actions} />}
        </li>
    );
}

/** The App, its Environment and the schedule's name, then the kind and the schedule's facts. */
function ScheduleWhat({ policy, place }: { policy: BackupPolicyRow; place?: string }) {
    const { formatDate, formatDateTime, timeZone } = useDateFormat();
    const deleted = Boolean(policy.keptUntil);
    const details = [
        rowSchedule(policy, timeZone),
        `to ${policy.storageName}`,
        policy.keptUntil ? `restorable until ${formatDate(policy.keptUntil)}` : undefined,
        policy.restorableUpTo ? `Restorable up to ${formatDateTime(policy.restorableUpTo)}` : undefined,
    ].filter(Boolean);
    return (
        <span className="bk-what">
            <span className="bk-name-line">
                <span className="bk-name" title={policy.appName}>
                    {policy.appName}
                </span>
                {place && <span className="bk-muted">{place}</span>}
                <span className="bk-muted bk-schedule-name" title={policy.name}>
                    {policy.name}
                </span>
                {(deleted || !policy.enabled) && (
                    <StatusBadge tone="neutral" size="sm">
                        {deleted ? "Deleted" : "Paused"}
                    </StatusBadge>
                )}
                <ChevronDown aria-hidden="true" className="bk-chev" />
            </span>
            <span className="bk-facts" title={scheduleSummary(policy, timeZone)}>
                <span>{BACKUP_KIND_LABELS[policy.kind] ?? policy.kind}</span>
                {details.map((fact) => ` · ${fact}`)}
                {policy.nextRunAt && (
                    <span className="bk-next-narrow"> · next {nextRunLabel(policy.nextRunAt, timeZone)}</span>
                )}
            </span>
        </span>
    );
}

function ScheduleTicks({ policy }: { policy: BackupPolicyRow }) {
    const labels = policy.runs
        .slice(0, TICKS)
        .reverse()
        .map(({ status }) => describeStatus("backupRun", status).label);
    const counts = [...new Set(labels)].map((label) => `${labels.filter((each) => each === label).length} ${label}`);
    return (
        <>
            <span className="bk-ticks" aria-hidden="true">
                {runTicks(policy.runs, TICKS).map((tick, index) => (
                    // The ticks never reorder: each is the nth latest Backup.
                    // biome-ignore lint/suspicious/noArrayIndexKey: a position, not an item
                    <span key={index} className={cn("bk-tick", tick)} title={labels[index]} />
                ))}
            </span>
            {labels.length > 0 && (
                <span className="sr-only">
                    {`Latest ${labels.length === 1 ? "Backup" : `${labels.length} Backups`}: ${counts.join(", ")}.`}
                </span>
            )}
        </>
    );
}

/** How long ago the latest Backup ended, or how it stands while it runs. */
function LastRun({ policy }: { policy: BackupPolicyRow }) {
    const latest = describeLastRun(policy.runs[0]);
    return (
        <span className={cn("bk-last", latest?.tone === "danger" && "bad")} aria-hidden="true">
            {latest?.at ? <RelativeTime at={latest.at} short /> : (latest?.label ?? "Not run yet")}
        </span>
    );
}

/** The latest Backup's size and when the next one runs, where the actions show under the pointer. */
function ScheduleRest({ policy }: { policy: BackupPolicyRow }) {
    const { formatDateTime, timeZone } = useDateFormat();
    const next = policy.nextRunAt;
    return (
        <span className="bk-rest" title={next ? `Next Backup ${formatDateTime(next)}` : undefined}>
            {[latestSize(policy), next ? `next ${nextRunLabel(next, timeZone)}` : undefined]
                .filter(Boolean)
                .join(" · ")}
        </span>
    );
}

/** The App's logo; a deleted database's engine logo; otherwise the kind's icon. */
function ScheduleMark({ policy, app }: { policy: BackupPolicyRow; app?: ScheduleApp }) {
    const engineType = Object.entries(BACKUP_ENGINE_BY_APP_TYPE).find(([, engine]) => engine === policy.databaseEngine);
    const source = app ? resolveAppIconSource(app) : engineType && resolveAppIconSource({ appType: engineType[0] });
    const Icon = policy.kind === "VOLUME" ? ProductIcon.volume : ProductIcon.database;
    return (
        <span className="bk-mark" aria-hidden="true">
            {source ? <img src={source} alt="" width={16} height={16} /> : <Icon />}
        </span>
    );
}

function ScheduleActions({ policy, actions }: { policy: BackupPolicyRow; actions: BackupActions }) {
    const [elsewhere, setElsewhere] = useState(false);
    const lost = policy.serverLost && policy.appId && !policy.keptUntil ? policy.appId : undefined;
    return (
        <>
            {!policy.keptUntil && (
                <Button
                    variant="outline"
                    size="xs"
                    className="shrink-0"
                    disabled={actions.busy}
                    onClick={Actions.handler(() => actions.backUpNow(policy))}
                    aria-label="Back up now"
                >
                    <Play /> <span className="bk-act-label">Back up now</span>
                </Button>
            )}
            {lost && (
                <Button
                    variant="outline"
                    size="xs"
                    className="shrink-0"
                    aria-label="Restore on another Server"
                    onClick={() => setElsewhere(true)}
                >
                    <ServerIcon /> <span className="bk-act-label">Restore on another Server</span>
                </Button>
            )}
            <ScheduleMenu policy={policy} actions={actions} onRestoreElsewhere={lost && (() => setElsewhere(true))} />
            {lost && (
                <RestoreElsewhereDialog
                    appId={lost}
                    appName={policy.appName}
                    open={elsewhere}
                    onOpenChange={setElsewhere}
                />
            )}
        </>
    );
}

/** The menu holds the row's buttons too, for the phone width where only the menu shows. */
const NARROW_ONLY = "min-[761px]:hidden";

function ScheduleMenu({
    policy,
    actions,
    onRestoreElsewhere,
}: {
    policy: BackupPolicyRow;
    actions: BackupActions;
    onRestoreElsewhere?: (() => void) | "" | undefined;
}) {
    return (
        <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
                <Button
                    variant="ghost"
                    size="icon-sm"
                    className="shrink-0"
                    aria-label={`More actions for ${policy.name}`}
                >
                    <More />
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-60">
                {!policy.keptUntil && (
                    <DropdownMenuItem
                        className={NARROW_ONLY}
                        disabled={actions.busy}
                        onSelect={Actions.handler(() => actions.backUpNow(policy))}
                    >
                        <Play /> Back up now
                    </DropdownMenuItem>
                )}
                {onRestoreElsewhere && (
                    <DropdownMenuItem className={NARROW_ONLY} onSelect={onRestoreElsewhere}>
                        <ServerIcon /> Restore on another Server
                    </DropdownMenuItem>
                )}
                <RestoreLatest policy={policy} actions={actions} />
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

/** Restores the newest completed Backup, the one most often wanted, without opening the schedule first. */
function RestoreLatest({ policy, actions }: { policy: BackupPolicyRow; actions: BackupActions }) {
    const artifact = policy.runs.find((run) => run.status === "COMPLETED" && run.artifact)?.artifact;
    if (!artifact) return null;
    const { restorable, restoreDisabled } = recoveryPointActions(policy, artifact, actions.busy);
    if (!restorable) return null;
    return (
        <DropdownMenuItem
            disabled={restoreDisabled}
            onSelect={Actions.handler(() => actions.restore(policy, artifact))}
        >
            <Restore /> Restore latest Backup
        </DropdownMenuItem>
    );
}

/** The page lists a schedule's latest 50 Backups; past that it says so instead of a count. */
const RUNS_LISTED = 50;

function runsHeading({ runs, storageName }: BackupPolicyRow) {
    const count =
        runs.length >= RUNS_LISTED
            ? `The latest ${RUNS_LISTED} Backups`
            : runs.length === 1
              ? "1 Backup"
              : `${runs.length} Backups`;
    return `${count} in ${storageName}, newest first`;
}

function ScheduleDetails({ policy, actions }: { policy: BackupPolicyRow; actions?: BackupActions }) {
    const recoveryPoints = usePagedItems(policy.runs);
    return (
        <div className="bk-runs">
            {!actions && (
                <p className="bk-runs-head">
                    {policy.appId ? `Only people who can change ${policy.appName}` : "Only an admin"} can restore, test
                    or stop these Backups, or download their recovery package.
                </p>
            )}
            {policy.runs.length === 0 ? (
                <p className="bk-runs-head">No Backups yet.</p>
            ) : (
                <div>
                    <p className="bk-runs-head">{runsHeading(policy)}</p>
                    <ListRowGroup aria-label={`Backups of ${policy.name}`} className="bk-run-list">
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
