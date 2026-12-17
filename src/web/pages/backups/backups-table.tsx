import {
    IconCircle,
    IconCircleCheckFilled,
    IconCircleDotFilled,
    IconCircleXFilled,
    IconRotate,
} from "@tabler/icons-react";
import { useMemo, useState } from "react";
import type { EnvironmentChoice } from "@/shared/contracts/app/backups";
import { environmentLabel } from "@/shared/format/environment";
import type { BackupPolicyRow } from "@/shared/model/backup-policy-row.model";
import { describeStatus } from "@/shared/status/registry";
import { FilterPicker } from "@/web/components/custom/filter-picker";
import { MoreRows, useLoadMore } from "@/web/components/custom/list-limit";
import QueryTabs from "@/web/components/custom/query-tabs";
import { SearchInput } from "@/web/components/custom/search-input";
import { Link } from "@/web/components/ui/link";
import { TabsContent, TabsList, TabsTrigger } from "@/web/components/ui/tabs";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { Actions } from "@/web/lib/utils/actions.utils";
import { cn } from "@/web/lib/utils/utils";
import { dayLabel, groupByDay } from "@/web/pages/deployments/deployment-history.utils";
import { BackupScheduleCard, type ScheduleApp } from "./backup-schedule-card";
import {
    BACKUP_KIND_LABELS,
    type BackupRunRow,
    isSafetyBackup,
    needsAttention,
    recoveryPointFacts,
} from "./backup-view.utils";
import { DatabaseRestoreDialog, type RestoreDatabase } from "./database-restore-dialog";
import { PhysicalRestoreDialog } from "./physical-restore-dialog";
import { useBackupActions } from "./use-backup-actions";

/** Past this many schedules, a search and a Project picker sit above them, as the design's long list has. */
const TOOLS_FROM = 9;
/** With that many, each Project shows its first schedules, then "Show all", until a search or a Project narrows them. */
const SCHEDULES_SHOWN = 3;
/** Activity shows a week of days at a time, and each day its first events, then "Show all". */
const ACTIVITY_DAYS = 7;
const DAY_EVENTS_SHOWN = 6;
const ALL = "all";

export default function BackupsTable({
    data: rows,
    databases,
    environments,
    canChange,
    apps = {},
}: {
    data: BackupPolicyRow[];
    databases: RestoreDatabase[];
    environments: EnvironmentChoice[];
    canChange: (policy: BackupPolicyRow) => boolean;
    /** The Apps the person may see, by id: each schedule's mark and Environment. */
    apps?: Readonly<Record<string, ScheduleApp>>;
}) {
    const actions = useBackupActions();
    const events = useMemo(() => allEvents(rows), [rows]);
    const [query, setQuery] = useState("");
    const [project, setProject] = useState(ALL);
    const ordered = useMemo(() => byProjectOrder(rows), [rows]);
    const shown = useMemo(() => filterSchedules(ordered, query, project), [ordered, query, project]);
    // Many schedules fold under their Project; a search or a picked Project shows every match.
    const folded = rows.length >= TOOLS_FROM && !query.trim() && project === ALL;
    const live = rows.filter(({ keptUntil }) => !keptUntil);
    const environmentName = (policy: BackupPolicyRow) =>
        environments.find(({ id }) => id === policy.environmentId)?.name;
    // A deleted App's Backups sit apart from their Project, so their place names it.
    const placeOf = (policy: BackupPolicyRow) => {
        const environment = environmentName(policy);
        if (!policy.keptUntil) return environment;
        return environment ? `${policy.projectName} · ${environmentLabel(environment)}` : policy.projectName;
    };
    const databaseName = (id: string) => databases.find((database) => database.id === id)?.name;

    return (
        <div className="space-y-6">
            <QueryTabs defaultValue="schedules" values={["schedules", "activity"]}>
                <TabsList>
                    <TabsTrigger value="schedules">
                        Schedules <span className="bk-count">{live.length}</span>
                    </TabsTrigger>
                    <TabsTrigger value="activity">Activity</TabsTrigger>
                </TabsList>
                <TabsContent value="schedules">
                    {rows.length >= TOOLS_FROM && (
                        <ScheduleTools
                            rows={rows}
                            query={query}
                            project={project}
                            onQuery={setQuery}
                            onProject={setProject}
                        />
                    )}
                    {shown.length === 0 ? (
                        <p className="bk-empty">No schedule matches.</p>
                    ) : (
                        <section aria-label="Backup schedules" className="bk-groups">
                            {scheduleGroups(shown).map(({ key, name, projectId, policies }) => (
                                <div key={key} className="bk-group">
                                    <p className="bk-group-label">
                                        {projectId ? <Link href={`/${projectId}`}>{name}</Link> : name}
                                        {(key === KEPT || rows.length >= TOOLS_FROM) && (
                                            <GroupCount count={policies.length} />
                                        )}
                                    </p>
                                    <ul className="bk-list" aria-label={`Backup schedules of ${name}`}>
                                        <MoreRows
                                            item
                                            limit={folded ? SCHEDULES_SHOWN : policies.length}
                                            noun="schedules"
                                            rows={policies.map((policy) => (
                                                <BackupScheduleCard
                                                    key={policy.id}
                                                    policy={policy}
                                                    actions={canChange(policy) ? actions : undefined}
                                                    app={policy.appId ? apps[policy.appId] : undefined}
                                                    environmentName={placeOf(policy)}
                                                />
                                            ))}
                                        />
                                    </ul>
                                </div>
                            ))}
                        </section>
                    )}
                </TabsContent>
                <TabsContent value="activity">
                    <BackupActivity events={events} environmentName={environmentName} databaseName={databaseName} />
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

/** A schedule's Project: its id, or for a deleted App's schedule, which has none, its Project's name. */
const projectKey = (policy: BackupPolicyRow) => policy.projectId ?? `name:${policy.projectName}`;

/**
 * The schedules in the order the page lists them: by Project, those with a schedule that needs someone first, then
 * by name; within each, those that need someone first. Grouping before paging keeps a Project whole across a page.
 */
function byProjectOrder(rows: BackupPolicyRow[]) {
    const urgent = new Set(rows.filter((policy) => needsAttention(policy)).map(projectKey));
    const rank = (policy: BackupPolicyRow) => (urgent.has(projectKey(policy)) ? 0 : 1);
    return rows
        .map((policy, index) => ({ policy, index }))
        .sort(
            (a, b) =>
                rank(a.policy) - rank(b.policy) ||
                a.policy.projectName.localeCompare(b.policy.projectName) ||
                projectKey(a.policy).localeCompare(projectKey(b.policy)) ||
                Number(needsAttention(b.policy)) - Number(needsAttention(a.policy)) ||
                a.index - b.index,
        )
        .map(({ policy }) => policy);
}

/** Schedules whose App, schedule name or Project holds the search, in the Project picked. */
function filterSchedules(rows: BackupPolicyRow[], query: string, project: string) {
    const words = query.trim().toLowerCase();
    return rows.filter(
        (policy) =>
            (project === ALL || projectKey(policy) === project) &&
            (!words ||
                [policy.appName, policy.name, policy.projectName].some((text) => text.toLowerCase().includes(words))),
    );
}

/** The group of the Backups of deleted Apps, kept for a while to restore from. */
const KEPT = "kept";

/**
 * The live schedules under their Project, in the order the page has them, then the deleted Apps' Backups in a group
 * of their own: they no longer run, so the Schedules count leaves them out, and each group counts what it lists.
 */
function scheduleGroups(policies: readonly BackupPolicyRow[]) {
    const kept = policies.filter(({ keptUntil }) => keptUntil);
    const groups = byProject(policies.filter(({ keptUntil }) => !keptUntil));
    return kept.length > 0 ? [...groups, { key: KEPT, name: "Kept from deleted Apps", policies: kept }] : groups;
}

/** The schedules under their Project, in the order the page has them. */
function byProject(policies: readonly BackupPolicyRow[]) {
    const groups: { key: string; name: string; projectId?: string; policies: BackupPolicyRow[] }[] = [];
    for (const policy of policies) {
        const key = projectKey(policy);
        const group = groups.find((each) => each.key === key);
        if (group) group.policies.push(policy);
        else groups.push({ key, name: policy.projectName, projectId: policy.projectId, policies: [policy] });
    }
    return groups;
}

function ScheduleTools({
    rows,
    query,
    project,
    onQuery,
    onProject,
}: {
    rows: BackupPolicyRow[];
    query: string;
    project: string;
    onQuery: (query: string) => void;
    onProject: (project: string) => void;
}) {
    const projects = [...new Map(rows.map((policy) => [projectKey(policy), policy.projectName]))].sort((a, b) =>
        a[1].localeCompare(b[1]),
    );
    return (
        <div className="bk-tools">
            <SearchInput
                value={query}
                onChange={(event) => onQuery(event.target.value)}
                placeholder="App or schedule"
                aria-label="Search schedules"
                containerClassName="bk-search md:w-65"
            />
            <FilterPicker
                label="Project"
                value={project}
                onChange={onProject}
                choices={[{ value: ALL, label: "All" }, ...projects.map(([value, label]) => ({ value, label }))]}
            />
        </div>
    );
}

type PolicyRun = { policy: BackupPolicyRow; run: BackupRunRow };
type BackupRestore = NonNullable<BackupRunRow["artifact"]>["restores"][number];
/** One line of Activity: a Backup, or a restore taken from one. */
type ActivityEvent = PolicyRun & { id: string; at: string; restore?: BackupRestore };

function allEvents(rows: BackupPolicyRow[]): ActivityEvent[] {
    const events = rows.flatMap((policy) =>
        policy.runs.flatMap((run) => [
            { policy, run, id: run.id, at: run.createdAt },
            ...(run.artifact?.restores ?? []).map((restore) => ({
                policy,
                run,
                restore,
                id: restore.id,
                at: restore.createdAt,
            })),
        ]),
    );
    // ISO 8601 UTC strings sort as text in time order; no Date objects are needed.
    return events.sort((a, b) => Number(b.at > a.at) - Number(b.at < a.at));
}

const GLYPH_TONE: Record<string, string> = { success: "ok", destructive: "fail", info: "busy" };
const GLYPH_ICON = { ok: IconCircleCheckFilled, fail: IconCircleXFilled, busy: IconCircleDotFilled } as const;

/** A restore shows the restore icon in its outcome's colour; a Backup shows its outcome. */
function Glyph({ tone, restore }: { tone: string; restore: boolean }) {
    const key = GLYPH_TONE[tone] as keyof typeof GLYPH_ICON | undefined;
    const Icon = restore ? IconRotate : key ? GLYPH_ICON[key] : IconCircle;
    return <Icon className={cn("bk-tl-glyph", key)} aria-hidden="true" />;
}

/** What a line says after its status: the Backup's kind and schedule, or for a restore where it went and from when. */
function eventFacts(
    event: ActivityEvent,
    databaseName: (id: string) => string | undefined,
    when: (at: string) => string,
) {
    const { policy, run, restore } = event;
    if (!restore)
        return [
            ...(isSafetyBackup(policy, run) ? ["Saved before restore"] : []),
            BACKUP_KIND_LABELS[policy.kind] ?? policy.kind,
            policy.name,
            ...recoveryPointFacts(run),
        ];
    const target =
        restore.newDatabaseName ??
        (restore.targetAppId && restore.targetAppId !== policy.appId ? databaseName(restore.targetAppId) : undefined);
    return [target && `into ${target}`, `from the Backup of ${when(run.createdAt)}`].filter((part) => !!part);
}

/** Every Backup across schedules, and every restore taken from one, newest first, under its day. */
function BackupActivity({
    events,
    environmentName,
    databaseName,
}: {
    events: ActivityEvent[];
    environmentName: (policy: BackupPolicyRow) => string | undefined;
    databaseName: (id: string) => string | undefined;
}) {
    const { formatDate, formatTime, formatDateTime } = useDateFormat();
    const now = new Date();
    const days = groupByDay(
        events.map((item) => ({ ...item, createdAt: new Date(item.at) })),
        (date) => dayLabel(date, now, formatDate),
    );
    const shownDays = useLoadMore(days, { step: ACTIVITY_DAYS, noun: "days" });
    if (events.length === 0)
        return (
            <section aria-label="Backup activity">
                <p className="bk-empty">No Backups yet.</p>
            </section>
        );
    return (
        <section aria-label="Backup activity">
            {shownDays.items.map(({ day, rows: dayEvents }) => (
                <div key={day}>
                    <p className="day-label">{day}</p>
                    <ol className="bk-tl" aria-label={day}>
                        <MoreRows
                            item
                            limit={DAY_EVENTS_SHOWN}
                            noun="events"
                            rows={dayEvents.map((event) => {
                                const { policy, run, restore, at } = event;
                                const { label, tone } = restore
                                    ? describeStatus("restoreRun", restore.status)
                                    : describeStatus("backupRun", run.status);
                                const place = [policy.projectName, environmentName(policy)].filter(Boolean).join(" · ");
                                const failed = (restore ?? run).status === "FAILED";
                                const problem = failed && (restore ?? run).errorMessage;
                                return (
                                    <li key={event.id} className="bk-tl-item">
                                        <Glyph tone={tone} restore={Boolean(restore)} />
                                        <div className="bk-tl-main">
                                            <p className="bk-tl-title">
                                                <span className="text-heading-14">{policy.appName}</span>{" "}
                                                <span className="bk-muted">{place}</span>
                                            </p>
                                            <p className="bk-tl-desc">
                                                <span className={cn(tone === "destructive" && "text-danger")}>
                                                    {label}
                                                </span>
                                                {" · "}
                                                {eventFacts(event, databaseName, (time) => formatDateTime(time)).join(
                                                    " · ",
                                                )}
                                            </p>
                                            {problem && <p className="bk-tl-problem">{problem}</p>}
                                        </div>
                                        <time className="bk-tl-end" dateTime={at} title={formatDateTime(at)}>
                                            {formatTime(at)}
                                        </time>
                                    </li>
                                );
                            })}
                        />
                    </ol>
                </div>
            ))}
            {shownDays.foot}
            <p className="bk-activity-note">
                Activity holds each schedule's latest 50 Backups and each Backup's latest 5 restores.
            </p>
        </section>
    );
}

/** A group of only deleted schedules shows no count rather than a 0 beside the schedules it lists. */
function GroupCount({ count }: { count: number }) {
    return count > 0 ? <span className="bk-count">{count}</span> : null;
}
