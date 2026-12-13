import { type ReactNode, useMemo } from "react";
import type { EnvironmentChoice } from "@/shared/contracts/app/backups";
import { formatRelativeTime } from "@/shared/format/date";
import type { BackupPolicyRow } from "@/shared/model/backup-policy-row.model";
import { Kpi, KpiUnit } from "@/web/components/custom/kpi";
import QueryTabs from "@/web/components/custom/query-tabs";
import { SimpleDataTable } from "@/web/components/custom/simple-data-table";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { TabsContent, TabsList, TabsTrigger } from "@/web/components/ui/tabs";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { usePagedItems } from "@/web/lib/hooks/use-paged-items";
import { Actions } from "@/web/lib/utils/actions.utils";
import { BackupScheduleCard } from "./backup-schedule-card";
import { type BackupRunRow, isActiveStatus, schedulesNeedingAttention } from "./backup-view.utils";
import { DatabaseRestoreDialog, type RestoreDatabase } from "./database-restore-dialog";
import { PhysicalRestoreDialog } from "./physical-restore-dialog";
import { useBackupActions } from "./use-backup-actions";

/** Open every schedule while there are only a few; past that, each opens on demand. */
const OPEN_BY_DEFAULT_LIMIT = 3;

export default function BackupsTable({
    data: rows,
    databases,
    environments,
    canChange,
}: {
    data: BackupPolicyRow[];
    databases: RestoreDatabase[];
    environments: EnvironmentChoice[];
    canChange: (policy: BackupPolicyRow) => boolean;
}) {
    const actions = useBackupActions();
    const runs = useMemo(() => allRuns(rows), [rows]);
    const schedules = usePagedItems(rows);

    return (
        <div className="space-y-6">
            <BackupKpis rows={rows} runs={runs} />
            <QueryTabs defaultValue="schedules" values={["schedules", "activity"]} className="space-y-4">
                <TabsList>
                    <TabsTrigger value="schedules">Schedules</TabsTrigger>
                    <TabsTrigger value="activity">Activity</TabsTrigger>
                </TabsList>
                <TabsContent value="schedules">
                    <ul className="space-y-3" aria-label="Backup schedules">
                        {schedules.items.map((policy) => (
                            <BackupScheduleCard
                                key={policy.id}
                                policy={policy}
                                actions={canChange(policy) ? actions : undefined}
                                defaultOpen={rows.length <= OPEN_BY_DEFAULT_LIMIT}
                            />
                        ))}
                    </ul>
                    {schedules.pager}
                </TabsContent>
                <TabsContent value="activity">
                    <BackupActivity runs={runs} />
                </TabsContent>
            </QueryTabs>
            <DatabaseRestoreDialog
                open={Boolean(actions.databaseRestore)}
                target={actions.databaseRestore}
                databases={databases}
                environments={environments}
                busy={actions.busy}
                onClose={actions.closeDatabaseRestore}
                onRestore={Actions.handler(actions.restoreInto)}
                onRestoreNew={Actions.handler(actions.restoreIntoNew)}
            />
            {/* Mounted per Backup, so a restore that went through asks again next time. */}
            {actions.physicalRestore && (
                <PhysicalRestoreDialog
                    key={actions.physicalRestore.artifactId}
                    target={actions.physicalRestore}
                    busy={actions.busy}
                    onClose={actions.closePhysicalRestore}
                    onRestore={Actions.handler(actions.restorePhysical)}
                />
            )}
        </div>
    );
}

type PolicyRun = { policy: BackupPolicyRow; run: BackupRunRow };

function allRuns(rows: BackupPolicyRow[]): PolicyRun[] {
    // ISO 8601 UTC strings sort as text in time order; no Date objects are needed.
    return rows
        .flatMap((policy) => policy.runs.map((run) => ({ policy, run })))
        .sort((a, b) => Number(b.run.createdAt > a.run.createdAt) - Number(b.run.createdAt < a.run.createdAt));
}

/** The same four-number summary the workspace Overview opens with. */
function BackupKpis({ rows: all, runs }: { rows: BackupPolicyRow[]; runs: PolicyRun[] }) {
    const rows = all.filter(({ keptUntil }) => !keptUntil);
    const active = rows.filter(({ enabled }) => enabled).length;
    const backups = runs.filter(({ run }) => run.status === "COMPLETED" && run.artifact).length;
    const running = runs.filter(({ run }) => isActiveStatus(run.status)).length;
    const failing = schedulesNeedingAttention(rows);
    const latest = runs.find(({ run }) => run.status === "COMPLETED");
    return (
        <div className="grid grid-cols-2 gap-x-6 gap-y-6 md:grid-cols-4">
            <Kpi label="Schedules" footer={active === rows.length ? "All active" : `${rows.length - active} paused`}>
                {active}
                <KpiUnit>/ {rows.length}</KpiUnit>
            </Kpi>
            <Kpi label="Backups" footer={running > 0 ? `${running} running` : undefined}>
                {backups}
            </Kpi>
            <Kpi label="Last Backup" footer={latest ? latest.policy.name : "None yet"}>
                <span className="text-heading-16">{latest ? formatRelativeTime(latest.run.createdAt) : "—"}</span>
            </Kpi>
            <Kpi
                label="Needs attention"
                footer={
                    failing.length === 0 ? (
                        "Nothing failing"
                    ) : (
                        <span className="text-danger">{failing.map(({ name }) => name).join(", ")}</span>
                    )
                }
            >
                {failing.length}
            </Kpi>
        </div>
    );
}

type ActivityRow = {
    id: string;
    schedule: string;
    source: string;
    createdAt: string;
    status: string;
    errorMessage: string | null;
};

const activityColumns: [string, string, boolean, (row: ActivityRow) => ReactNode][] = [
    [
        "schedule",
        "Schedule",
        true,
        (row) => (
            <div className="min-w-0 max-w-[480px] space-y-1">
                <p className="truncate text-heading-14" title={row.schedule}>
                    {row.schedule}
                </p>
                <p className="truncate text-copy-13 text-muted-foreground" title={row.source}>
                    {row.source}
                </p>
                {row.status === "FAILED" && row.errorMessage && (
                    <p className="wrap-anywhere whitespace-normal text-copy-13 text-danger">{row.errorMessage}</p>
                )}
            </div>
        ),
    ],
    ["createdAt", "Started", true, (row) => <StartedAt date={row.createdAt} />],
    ["status", "Status", true, (row) => <StatusBadge object="backupRun" status={row.status} />],
];

function StartedAt({ date }: { date: string }) {
    const { formatDateTime } = useDateFormat();
    return <span className="whitespace-nowrap tabular-nums">{formatDateTime(date)}</span>;
}

/** Every Backup across schedules, newest first. */
function BackupActivity({ runs }: { runs: PolicyRun[] }) {
    const rows = useMemo(
        () =>
            runs.map(
                ({ policy, run }): ActivityRow => ({
                    id: run.id,
                    schedule: policy.name,
                    source: `${policy.projectName} / ${policy.appName}`,
                    createdAt: run.createdAt,
                    status: run.status,
                    errorMessage: run.errorMessage,
                }),
            ),
        [runs],
    );
    return (
        <section aria-label="Backup activity">
            <SimpleDataTable
                tableIdentifier="backup-activity"
                columns={activityColumns}
                data={rows}
                emptyTitle="No Backups yet"
            />
        </section>
    );
}
