import * as TabsPrimitive from "@radix-ui/react-tabs";
import { Fragment, type ReactNode, useMemo, useState } from "react";
import { monitoringContracts } from "@/shared/contracts/app/monitoring";
import { notificationContracts } from "@/shared/contracts/app/notifications";
import type { AppMonitoringUsageModel } from "@/shared/model/app-monitoring-usage.model";
import { METRIC_RANGE_KEYS, METRIC_RANGES, type MetricRange } from "@/shared/model/metrics.model";
import { type UsageAlertKind, usageAlertRules } from "@/shared/model/usage-alert.model";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { FilterPicker } from "@/web/components/custom/filter-picker";
import { Link } from "@/web/components/ui/link";
import { SegmentedControl, SegmentedControlItem } from "@/web/components/ui/segmented-control";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useServerMetricSeries } from "@/web/lib/hooks/use-metric-series";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { cn } from "@/web/lib/utils/utils";
import { AppsTable } from "./app-monitoring";
import { VolumesTable } from "./app-volumes-monitoring";
import {
    busiestFirst,
    busiestWords,
    type ServerRow,
    type ServerUsage,
    scopeLine,
    serverKey,
    serverRows,
    serverRowsFold,
    serversToRead,
    statTiles,
    tableOrder,
    type UsageStat,
    unreachableTitle,
    usagePast,
} from "./monitoring.utils";
import { DiskRanking, LINES_SHOWN, LinesPicker, StatTiles, UsageChart, type UsageThresholds } from "./monitoring-board";
import { drawnServers } from "./monitoring-lines.utils";
import { ServersTable } from "./monitoring-servers";
import { MonitoringEmpty } from "./monitoring-states";
import { busiestApps, ownVolumes, type VolumeUsage, volumesCount } from "./monitoring-tables.utils";
import { RefreshNote, useMonitoringRefresh } from "./use-monitoring-refresh";
import { type ServerLine, useServerLines } from "./use-server-lines";
import { useServerStates } from "./use-server-states";

const ALL = "all";
const SERVERS_REFRESH_MS = 5_000;
const APPS_REFRESH_MS = 10_000;

/** The page's title and the line under it; the line keeps its height while the Servers load, so nothing moves. */
function MonitoringHead({ sub, actions }: { sub?: ReactNode; actions?: ReactNode }) {
    return (
        <div className="page-head">
            <div className="min-w-0">
                <h1>Monitoring</h1>
                <p className="sub">{sub ?? " "}</p>
            </div>
            {actions && <div className="actions">{actions}</div>}
        </div>
    );
}

/** The usage Alert levels the Organization set, which only an admin may read; others see no level lines. */
function useUsageThresholds(): UsageThresholds {
    const { permissions } = usePermissions();
    const admin = permissions?.can.manageOrganization === true;
    const { data } = useApiQuery(notificationContracts.getNotifications, {}, { enabled: admin });
    if (!admin || !data) return {};
    const rules = usageAlertRules(data.usageAlerts);
    const level = (kind: UsageAlertKind) => rules.find((rule) => rule.kind === kind && rule.enabled)?.threshold;
    return { cpu: level("SERVER_CPU_HIGH"), memory: level("SERVER_MEMORY_HIGH"), disk: level("SERVER_DISK_HIGH") };
}

function RangePicker({ value, onChange }: { value: MetricRange; onChange: (range: MetricRange) => void }) {
    return (
        <SegmentedControl
            aria-label="Chart range"
            className="sm range-seg"
            value={value}
            onValueChange={(range) => onChange(range as MetricRange)}
        >
            {METRIC_RANGE_KEYS.map((range) => (
                <SegmentedControlItem key={range} value={range}>
                    {range === "live" && (
                        <span className={cn("dot", value === "live" ? "ok live" : "off")} aria-hidden="true" />
                    )}
                    {METRIC_RANGES[range].label}
                </SegmentedControlItem>
            ))}
        </SegmentedControl>
    );
}

/**
 * The line under the title: what is in view, then a Compute Fastploy can't reach, then each Server past a level, the
 * furthest first. "No Server near its limits" only when nothing is wrong.
 */
function ScopeSub({
    rows,
    computeChosen,
    unreachable,
}: {
    rows?: ServerRow[];
    computeChosen: boolean;
    unreachable?: string;
}) {
    if (!rows) return "\u00a0";
    const usage = rows.flatMap(({ usage }) => (usage ? [usage] : []));
    const statuses = [...(unreachable ? [{ text: unreachable, tone: "danger" }] : []), ...usagePast(usage).slice(0, 2)];
    if (statuses.length === 0 && rows.length > 0) statuses.push({ text: "No Server near its limits", tone: "ok" });
    return (
        <>
            <span>{scopeLine(rows, computeChosen)}</span>
            {statuses.map(({ text, tone }) => (
                <Fragment key={text}>
                    <span className="sep-dot" />
                    <span className="status">
                        <span className={cn("dot", tone)} />
                        {text}
                    </span>
                </Fragment>
            ))}
        </>
    );
}

type Folds = { servers: boolean; apps: boolean; volumes: boolean };

/**
 * What the person chose on the page, kept across a new range or Compute: the board's tab, the lines picked, and
 * which tables are open. The toggles keep their identity, so the memoised tables don't draw again for them.
 */
function useMonitoringView() {
    const [stat, setStat] = useState<UsageStat>("cpu");
    const [picked, setPicked] = useState<string[]>();
    const [open, setOpen] = useState<Folds>({ servers: false, apps: false, volumes: false });
    const toggles = useMemo(() => {
        const toggle = (table: keyof Folds) => () => setOpen((folds) => ({ ...folds, [table]: !folds[table] }));
        return { servers: toggle("servers"), apps: toggle("apps"), volumes: toggle("volumes") };
    }, []);
    return { stat, setStat, picked, setPicked, open, toggles };
}

type MonitoringView = ReturnType<typeof useMonitoringView>;

/**
 * The range and Compute pickers over the board, the Servers, Apps and Volumes, each reading its own. The pickers
 * show before the Compute list loads, so the page's head keeps its shape; the list only adds choices to them.
 */
export default function MonitoringDashboard() {
    const computes = useApiQuery(monitoringContracts.listMonitoringComputes);
    const [selection, setSelection] = useState(ALL);
    const [range, setRange] = useState<MetricRange>("1h");
    const view = useMonitoringView();
    const computeId = selection === ALL ? undefined : selection;
    const choices = [
        { value: ALL, label: "All" },
        ...(computes.data ?? []).map((compute) => ({ value: compute.id, label: compute.name })),
    ];
    const actions = (
        <>
            <RangePicker value={range} onChange={setRange} />
            <FilterPicker label="Compute" value={selection} choices={choices} onChange={setSelection} />
        </>
    );
    if (computes.error && !computes.data) {
        return (
            <>
                <MonitoringHead />
                <ErrorBlock presentation={presentFailure(computes.error)} />
            </>
        );
    }
    return (
        <MonitoringBody
            computeId={computeId}
            computeIds={computeId ? [computeId] : (computes.data ?? []).map(({ id }) => id)}
            range={range}
            actions={actions}
            unreachable={computes.data && unreachableTitle(computes.data, computeId)}
            view={view}
        />
    );
}

const NO_SERVERS: ServerUsage[] = [];
const KEY_GAP = "\n";

/**
 * The Servers the page reads a history for, the rows on screen and the lines picked, and the lines the chart draws,
 * for which alone the Live range reads each Server every ten seconds. The drawn Servers are held as their keys in one
 * string, which stays equal while the same Servers are drawn though each refresh brings new objects for them.
 */
function useBoardLines(range: MetricRange, ordered: ServerUsage[] | undefined, view: MonitoringView) {
    const { stat, picked, open } = view;
    const read = useMemo(
        () => serversToRead(ordered ?? NO_SERVERS, stat, open.servers, picked),
        [ordered, stat, open.servers, picked],
    );
    const drawnKey = ordered && drawnServers(ordered, picked, LINES_SHOWN).map(serverKey).join(KEY_GAP);
    // The network and disk tabs draw no line per Server, so they read none live.
    const liveKey = stat === "cpu" || stat === "memory" ? (drawnKey ?? "") : "";
    const live = useMemo(() => new Set(liveKey.split(KEY_GAP)), [liveKey]);
    const lines = useServerLines(range, read, live);
    const drawn = useMemo(() => {
        if (drawnKey === undefined) return undefined;
        const lineOf = new Map(lines.map((line) => [line.key, line]));
        return drawnKey.split(KEY_GAP).flatMap((key) => lineOf.get(key) ?? []);
    }, [drawnKey, lines]);
    return { lines, drawn };
}

function MonitoringBody({
    computeId,
    computeIds,
    range,
    actions,
    unreachable,
    view,
}: {
    computeId?: string;
    computeIds: string[];
    range: MetricRange;
    actions: ReactNode;
    unreachable?: string;
    view: MonitoringView;
}) {
    const servers = useMonitoringRefresh(monitoringContracts.getServerUsage, computeId, SERVERS_REFRESH_MS);
    const apps = useMonitoringRefresh(monitoringContracts.getAppUsage, computeId, APPS_REFRESH_MS);
    const volumes = useMonitoringRefresh(monitoringContracts.getVolumeUsage, computeId, APPS_REFRESH_MS);
    const states = useServerStates(computeIds);
    const summed = useServerMetricSeries(range, computeId);
    const { stat } = view;
    // An admin's empty page waits for the Compute pages too, which may list a lost Server.
    const usage = servers.data?.length === 0 && states.shown && !states.loaded ? undefined : servers.data;
    const ordered = useMemo(() => usage && busiestFirst(usage, stat), [usage, stat]);
    const rows = useMemo(() => usage && tableOrder(serverRows(usage, states.known), stat), [usage, states.known, stat]);
    const { lines, drawn } = useBoardLines(range, ordered, view);

    if (rows?.length === 0) return <NothingToMonitor unreachable={unreachable} actions={actions} />;
    return (
        <>
            <MonitoringHead
                sub={<ScopeSub rows={rows} computeChosen={computeId !== undefined} unreachable={unreachable} />}
                actions={actions}
            />
            <UsageBoard view={view} range={range} servers={ordered} lines={lines} drawn={drawn} summed={summed} />
            {/* The sections come in together under the board, so none of them pushes another down as it loads. */}
            {rows && apps.data && volumes.data && (
                <MonitoringSections
                    rows={rows}
                    lines={lines}
                    view={view}
                    range={range}
                    apps={apps.data}
                    volumes={volumes.data}
                    stale={{ servers: servers.stale || summed.stale, apps: apps.stale, volumes: volumes.stale }}
                    states={states}
                    unreachable={unreachable}
                />
            )}
        </>
    );
}

/** No Server reports usage: the pickers stay only while some Compute can't be reached, to look at another. */
function NothingToMonitor({ unreachable, actions }: { unreachable?: string; actions: ReactNode }) {
    return (
        <>
            <MonitoringHead sub={unreachable ?? "No Servers yet"} actions={unreachable && actions} />
            <MonitoringEmpty unreachable={unreachable} />
        </>
    );
}

/**
 * The stat tiles over the chart of the one picked, or over the disks ranked; `servers` is unset while loading. The
 * tiles are the tabs of one Radix Tabs root, whose panel is labelled by the tile chosen.
 */
function UsageBoard({
    view,
    range,
    servers,
    lines,
    drawn,
    summed,
}: {
    view: MonitoringView;
    range: MetricRange;
    servers?: ServerUsage[];
    lines: ServerLine[];
    drawn?: ServerLine[];
    summed: ReturnType<typeof useServerMetricSeries>;
}) {
    const { stat, setStat, picked, setPicked, open, toggles } = view;
    const thresholds = useUsageThresholds();
    const tiles = statTiles(servers ?? [], summed.series?.points.at(-1), range);
    const chooser = stat !== "network" && servers !== undefined && servers.length > LINES_SHOWN;
    return (
        <TabsPrimitive.Root value={stat} onValueChange={(value) => setStat(value as UsageStat)} asChild>
            <section className="usage-board" aria-label="Usage">
                <StatTiles tiles={tiles} live={range === "live"} loading={!servers} />
                <TabsPrimitive.Content value={stat}>
                    {stat === "disk" ? (
                        <DiskRanking
                            servers={servers}
                            lines={lines}
                            range={range}
                            threshold={thresholds.disk}
                            open={open.servers}
                            onToggle={toggles.servers}
                        />
                    ) : (
                        <UsageChart
                            stat={stat}
                            range={range}
                            now={summed.now}
                            lines={drawn}
                            summed={summed.series?.points}
                            threshold={stat === "network" ? undefined : thresholds[stat]}
                            picker={chooser && <LinesPicker servers={servers} picked={picked} onPick={setPicked} />}
                        />
                    )}
                </TabsPrimitive.Content>
            </section>
        </TabsPrimitive.Root>
    );
}

/** The Servers, Apps and Volumes in view, each table with the Compute column only when they span several. */
function MonitoringSections({
    rows,
    lines,
    view,
    range,
    apps,
    volumes,
    stale,
    states,
    unreachable,
}: {
    rows: ServerRow[];
    lines: ServerLine[];
    view: MonitoringView;
    range: MetricRange;
    apps: AppMonitoringUsageModel[];
    volumes: VolumeUsage[];
    stale: { servers: boolean; apps: boolean; volumes: boolean };
    states: { shown: boolean; loaded: boolean };
    unreachable?: string;
}) {
    const { stat, open, toggles } = view;
    const severalComputes = new Set(rows.map(({ computeId }) => computeId)).size > 1;
    const count = serverRowsFold(rows.length) ? `${rows.length} · ${busiestWords(stat)}` : `${rows.length}`;
    return (
        <>
            <section className="section" aria-labelledby="monitoring-servers">
                <div className="section-head">
                    <h2 id="monitoring-servers">Servers</h2>
                    <span className="count">{count}</span>
                    <div className="actions">
                        <RefreshNote stale={stale.servers} />
                        <Link href="/compute" className="btn btn-ghost btn-sm focus-visible:focus-ring">
                            Manage Compute
                        </Link>
                    </div>
                </div>
                <ServersTable
                    rows={rows}
                    lines={lines}
                    stat={stat}
                    range={range}
                    severalComputes={severalComputes}
                    states={states.shown}
                    statesLoaded={states.loaded}
                    open={open.servers}
                    onToggle={toggles.servers}
                />
            </section>
            <AppsSection
                apps={busiestApps(apps)}
                stale={stale.apps}
                severalComputes={severalComputes}
                unreachable={unreachable}
                open={open.apps}
                onToggle={toggles.apps}
            />
            <VolumesSection
                volumes={ownVolumes(volumes)}
                stale={stale.volumes}
                severalComputes={severalComputes}
                open={open.volumes}
                onToggle={toggles.volumes}
            />
        </>
    );
}

type SectionFold = { open: boolean; onToggle: () => void };

function AppsSection({
    apps,
    stale,
    severalComputes,
    unreachable,
    open,
    onToggle,
}: {
    apps: AppMonitoringUsageModel[];
    stale: boolean;
    severalComputes: boolean;
    unreachable?: string;
} & SectionFold) {
    return (
        <section className="section" aria-labelledby="monitoring-apps">
            <div className="section-head">
                <h2 id="monitoring-apps">Apps</h2>
                {apps.length > 0 && <span className="count">{apps.length} · busiest first</span>}
                <div className="actions">
                    <RefreshNote stale={stale} />
                </div>
            </div>
            {apps.length === 0 ? (
                <div className="table-wrap">
                    <div className="empty">
                        <h3>{unreachable ?? "No Apps yet"}</h3>
                        {unreachable && <p>Usage shows once it's back.</p>}
                    </div>
                </div>
            ) : (
                <AppsTable apps={apps} severalComputes={severalComputes} open={open} onToggle={onToggle} />
            )}
        </section>
    );
}

function VolumesSection({
    volumes,
    stale,
    severalComputes,
    open,
    onToggle,
}: {
    volumes: VolumeUsage[];
    stale: boolean;
    severalComputes: boolean;
} & SectionFold) {
    return (
        <section className="section" aria-labelledby="monitoring-volumes">
            <div className="section-head">
                <h2 id="monitoring-volumes">Volumes</h2>
                {volumesCount(volumes) && <span className="count">{volumesCount(volumes)}</span>}
                <div className="actions">
                    <RefreshNote stale={stale} />
                </div>
            </div>
            {volumes.length === 0 ? (
                <div className="table-wrap">
                    <div className="empty">
                        <h3>No Volumes yet</h3>
                    </div>
                </div>
            ) : (
                <VolumesTable volumes={volumes} severalComputes={severalComputes} open={open} onToggle={onToggle} />
            )}
        </section>
    );
}
