import * as TabsPrimitive from "@radix-ui/react-tabs";
import { useQueryClient } from "@tanstack/react-query";
import { Fragment, type ReactNode, useMemo, useState } from "react";
import { keys } from "@/shared/api/keys";
import { monitoringContracts } from "@/shared/contracts/app/monitoring";
import type { AppMonitoringUsageModel } from "@/shared/model/app-monitoring-usage.model";
import { METRIC_RANGE_KEYS, METRIC_RANGES, type MetricRange } from "@/shared/model/metrics.model";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { FilterPicker } from "@/web/components/custom/filter-picker";
import { Link } from "@/web/components/ui/link";
import { SegmentedControl, SegmentedControlItem } from "@/web/components/ui/segmented-control";
import { SkeletonRows } from "@/web/components/ui/skeleton";
import { useApiContext } from "@/web/lib/api/api-provider";
import { apiQuery } from "@/web/lib/api/api-queries";
import { plainFailure, presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useServerMetricSeries } from "@/web/lib/hooks/use-metric-series";
import { useShownRange } from "@/web/lib/hooks/use-shown-range";
import { useUsageThresholds } from "@/web/lib/hooks/use-usage-thresholds";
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
import { DiskRanking, LINES_SHOWN, LinesPicker, StatTiles, UsageChart } from "./monitoring-board";
import { drawnServers } from "./monitoring-lines.utils";
import { ServersTable } from "./monitoring-servers";
import { MonitoringEmpty } from "./monitoring-states";
import { busiestApps, ownVolumes, type VolumeUsage, volumesCount } from "./monitoring-tables.utils";
import { RefreshNote, useMonitoringRefresh } from "./use-monitoring-refresh";
import { type MonitoringScope, useMonitoringScope } from "./use-monitoring-scope";
import { type ServerLine, serverHistory, useServerLines } from "./use-server-lines";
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
    of,
    unreachable,
}: {
    rows?: ServerRow[];
    computeChosen: boolean;
    /** How many Servers the Compute has, while one of them is chosen. */
    of?: number;
    unreachable?: string;
}) {
    if (!rows) return "\u00a0";
    const usage = rows.flatMap(({ usage }) => (usage ? [usage] : []));
    const statuses = [...(unreachable ? [{ text: unreachable, tone: "danger" }] : []), ...usagePast(usage).slice(0, 2)];
    if (statuses.length === 0 && rows.length > 0) statuses.push({ text: "No Server near its limits", tone: "ok" });
    return (
        <>
            <span>{scopeLine(rows, computeChosen, of)}</span>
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
 * The range, Compute and Server pickers over the board, the Servers, Apps and Volumes, each reading its own. The
 * pickers show before the Compute list loads, so the page's head keeps its shape; the list only adds choices to them.
 * What they show is in the page's address, so a Server's "Open in Monitoring" opens on that Server.
 */
export default function MonitoringDashboard() {
    const computes = useApiQuery(monitoringContracts.listMonitoringComputes);
    const [scope, choose] = useMonitoringScope();
    const [range, setRange] = useState<MetricRange>("1h");
    const view = useMonitoringView();
    // A Compute the address names but the Organization no longer has shows every Compute instead.
    const known = !computes.data || computes.data.some(({ id }) => id === scope.computeId);
    const computeId = known ? scope.computeId : undefined;
    const choices = [
        { value: ALL, label: "All" },
        ...(computes.data ?? []).map((compute) => ({ value: compute.id, label: compute.name })),
    ];
    const actions = (
        <>
            <RangePicker value={range} onChange={setRange} />
            <FilterPicker
                label="Compute"
                value={computeId ?? ALL}
                choices={choices}
                onChange={(value) => choose({ computeId: value === ALL ? undefined : value })}
            />
        </>
    );
    const listed = computes.data ?? (computes.isLoadingError ? [] : undefined);
    return (
        <MonitoringBody
            computeId={computeId}
            serverName={computeId && scope.serverName}
            onChoose={choose}
            computeIds={computeId ? [computeId] : listed?.map(({ id }) => id)}
            picked={range}
            actions={actions}
            notice={
                computes.isLoadingError && (
                    <ErrorBlock
                        presentation={presentFailure(computes.error, { thing: "The Compute list" })}
                        onRetry={computes.refetch}
                        className="mb-6"
                    />
                )
            }
            unreachable={computes.data && unreachableTitle(computes.data, computeId)}
            view={view}
        />
    );
}

const NO_SERVERS: ServerUsage[] = [];
const KEY_GAP = "\n";

/**
 * The Servers the page reads a history for, the rows on screen and the lines picked; the lines the chart draws; and the
 * range they cover, which follows the one picked once every line and the summed series have it. For the lines drawn
 * alone the Live range reads each Server every ten seconds. The drawn Servers are held as their keys in one
 * string, which stays equal while the same Servers are drawn though each refresh brings new objects for them.
 */
function useBoardLines(
    pickedRange: MetricRange,
    summedOver: { computeId?: string; serverName?: string },
    ordered: ServerUsage[] | undefined,
    view: MonitoringView,
) {
    const { client } = useApiContext();
    const { stat, picked, open } = view;
    const read = useMemo(
        () => serversToRead(ordered ?? NO_SERVERS, stat, open.servers, picked),
        [ordered, stat, open.servers, picked],
    );
    const { range, loading } = useShownRange(pickedRange, (next) => [
        apiQuery(client, monitoringContracts.getServerSeries, { query: { ...summedOver, range: next } }),
        ...read.map((server) => serverHistory(client, server, next)),
    ]);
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
    return { range, loading, lines, drawn };
}

/**
 * The Server picker: every Server in view, under its Compute's name when they span several. Picking one names its
 * Compute too, as a Server's name is unique only there; "All" goes back to the Compute's Servers, or to every one.
 * It shows once there are two Servers to pick between, or one is chosen.
 */
function ServerPicker({
    servers = NO_SERVERS,
    computeId,
    serverName,
    onChoose,
}: {
    servers?: ServerUsage[];
    computeId?: string;
    serverName?: string;
    onChoose: (scope: MonitoringScope) => void;
}) {
    // One Server alone has nothing to pick between, unless a link chose it.
    if (servers.length < 2 && !serverName) return null;
    const byCompute = Map.groupBy(
        servers.toSorted((a, b) => a.computeName.localeCompare(b.computeName) || a.name.localeCompare(b.name)),
        ({ computeId }) => computeId,
    );
    const choicesOf = (group: ServerUsage[]) =>
        group.map((server) => ({ value: serverKey(server), label: server.name }));
    const groups = [...byCompute.entries()].map(([id, group]) => ({
        id,
        group: `Compute ${group[0]?.computeName}`,
        choices: choicesOf(group),
    }));
    const all = { value: ALL, label: "All" };
    return (
        <FilterPicker
            label="Server"
            value={computeId && serverName ? serverKey({ computeId, name: serverName }) : ALL}
            choices={groups.length > 1 ? [all, ...groups] : [all, ...groups.flatMap(({ choices }) => choices)]}
            onChange={(value) => {
                if (value === ALL) return onChoose({ computeId });
                const server = servers.find((candidate) => serverKey(candidate) === value);
                if (server) onChoose({ computeId: server.computeId, serverName: server.name });
            }}
        />
    );
}

/**
 * The Server chosen, once the Compute's Servers list it; one the Compute no longer has shows them all. Until they
 * load, the chosen one is read as asked, so the chart doesn't first draw the whole Compute.
 */
function chosenServer(servers: ServerUsage[] | undefined, serverName: string | undefined) {
    if (!serverName || !servers) return serverName;
    return servers.some(({ name }) => name === serverName) ? serverName : undefined;
}

/**
 * The Servers on the board and in the table, only the one chosen when there is one. An empty page waits for the
 * person's access and the Compute list, and an admin's for the Compute pages, which may list a lost Server: until then
 * it shows the loading board, never "No Servers yet" first.
 */
function useServersInView(
    servers: ServerUsage[] | undefined,
    serverName: string | undefined,
    states: ReturnType<typeof useServerStates>,
    stat: UsageStat,
) {
    const inView = useMemo(
        () => (serverName ? servers?.filter(({ name }) => name === serverName) : servers),
        [servers, serverName],
    );
    const usage = inView?.length === 0 && !states.settled ? undefined : inView;
    const ordered = useMemo(() => usage && busiestFirst(usage, stat), [usage, stat]);
    const rows = useMemo(() => {
        const all = usage && tableOrder(serverRows(usage, states.known), stat);
        return serverName ? all?.filter(({ name }) => name === serverName) : all;
    }, [usage, states.known, stat, serverName]);
    return { ordered, rows };
}

/** With one Server chosen: how many the Compute has, and what the sections that span them all say they cover. */
function oneOf(servers: ServerUsage[] | undefined, serverName: string | undefined) {
    if (!serverName || !servers) return undefined;
    const compute = servers[0]?.computeName;
    return { of: servers.length, across: compute && `every Server of ${compute}` };
}

const spansComputes = (rows: ServerRow[] | undefined) => new Set(rows?.map(({ computeId }) => computeId)).size > 1;

function MonitoringBody({
    computeId,
    serverName: asked,
    onChoose,
    computeIds,
    picked,
    actions,
    notice,
    unreachable,
    view,
}: {
    computeId?: string;
    serverName?: string;
    onChoose: (scope: MonitoringScope) => void;
    computeIds?: string[];
    /** The range picked; what is on screen follows it once its reads are in. */
    picked: MetricRange;
    actions: ReactNode;
    /** What went wrong with the pickers' list, above the sections, which read their own. */
    notice: ReactNode;
    unreachable?: string;
    view: MonitoringView;
}) {
    const servers = useMonitoringRefresh(monitoringContracts.getServerUsage, computeId, SERVERS_REFRESH_MS);
    const apps = useMonitoringRefresh(monitoringContracts.getAppUsage, computeId, APPS_REFRESH_MS);
    const volumes = useMonitoringRefresh(monitoringContracts.getVolumeUsage, computeId, APPS_REFRESH_MS);
    const states = useServerStates(computeIds);
    const serverName = chosenServer(servers.data, asked);
    const { ordered, rows } = useServersInView(servers.data, serverName, states, view.stat);
    const board = useBoardLines(picked, { computeId, serverName }, ordered, view);
    const summed = useServerMetricSeries(board.range, computeId, serverName);
    const one = oneOf(servers.data, serverName);
    const pickers = (
        <>
            {actions}
            <ServerPicker servers={servers.data} computeId={computeId} serverName={serverName} onChoose={onChoose} />
        </>
    );

    if (rows?.length === 0) return <NothingToMonitor unreachable={unreachable} actions={actions} notice={notice} />;
    const severalComputes = spansComputes(rows);
    return (
        <>
            <MonitoringHead
                sub={
                    <ScopeSub
                        rows={rows}
                        computeChosen={computeId !== undefined}
                        of={one?.of}
                        unreachable={unreachable}
                    />
                }
                actions={pickers}
            />
            {notice}
            <span role="status" className="sr-only">
                {board.loading && `Loading ${METRIC_RANGES[picked].label}`}
            </span>
            <ServerSections
                read={servers}
                servers={ordered}
                rows={rows}
                board={board}
                summed={summed}
                view={view}
                states={states}
                severalComputes={severalComputes}
            />
            <AppsSection
                read={apps}
                severalComputes={severalComputes}
                unreachable={unreachable}
                across={one?.across}
                open={view.open.apps}
                onToggle={view.toggles.apps}
            />
            <VolumesSection
                read={volumes}
                severalComputes={severalComputes}
                across={one?.across}
                open={view.open.volumes}
                onToggle={view.toggles.volumes}
            />
        </>
    );
}

/** The board and the Servers table; both show the same read, so its failure stands once for both. */
function ServerSections({
    read,
    servers,
    rows,
    board,
    summed,
    view,
    states,
    severalComputes,
}: {
    read: Pick<SectionRead<ServerUsage>, "stale" | "failed" | "retry">;
    servers?: ServerUsage[];
    rows?: ServerRow[];
    board: ReturnType<typeof useBoardLines>;
    summed: ReturnType<typeof useServerMetricSeries>;
    view: MonitoringView;
    states: { shown: boolean; loaded: boolean };
    severalComputes: boolean;
}) {
    if (read.failed) return <ReadFailed read={read} thing="Server usage" />;
    return (
        <>
            <UsageBoard {...board} view={view} servers={servers} summed={summed} />
            <ServersSection
                rows={rows}
                lines={board.lines}
                view={view}
                range={board.range}
                stale={read.stale || summed.stale}
                severalComputes={severalComputes}
                states={states}
            />
        </>
    );
}

/** No Server reports usage: the pickers stay only while some Compute can't be reached, to look at another. */
function NothingToMonitor({
    unreachable,
    actions,
    notice,
}: {
    unreachable?: string;
    actions: ReactNode;
    notice: ReactNode;
}) {
    return (
        <>
            <MonitoringHead sub={unreachable ?? "No Servers yet"} actions={unreachable && actions} />
            {notice}
            <MonitoringEmpty unreachable={unreachable} />
        </>
    );
}

/**
 * What the chart says instead of drawing: the summed series, whose time ends the axis, couldn't be read, or none of
 * its lines could. Trying again reads every history on screen.
 */
function useHistoryFailure(summed: ReturnType<typeof useServerMetricSeries>, drawn: ServerLine[] | undefined) {
    const queryClient = useQueryClient();
    const noLine = drawn !== undefined && drawn.length > 0 && drawn.every(({ points }) => points === null);
    if (!summed.failed && !noLine) return undefined;
    return {
        presentation: summed.failed
            ? presentFailure(summed.failed.error, { thing: "Usage history" })
            : plainFailure("Usage history couldn't load."),
        onRetry: () =>
            queryClient.refetchQueries({ queryKey: keys.prefix(monitoringContracts.getServerSeries), type: "active" }),
    };
}

/**
 * The stat tiles over the chart of the one picked, or over the disks ranked; `servers` is unset while loading. The
 * tiles are the tabs of one Radix Tabs root, whose panel is labelled by the tile chosen.
 */
function UsageBoard({
    view,
    range,
    loading,
    servers,
    lines,
    drawn,
    summed,
}: {
    view: MonitoringView;
    range: MetricRange;
    /** Another range is on its way, and the board still shows this one. */
    loading: boolean;
    servers?: ServerUsage[];
    lines: ServerLine[];
    drawn?: ServerLine[];
    summed: ReturnType<typeof useServerMetricSeries>;
}) {
    const { stat, setStat, picked, setPicked, open, toggles } = view;
    const thresholds = useUsageThresholds();
    const tiles = statTiles(servers ?? [], summed.series?.points.at(-1));
    const failure = useHistoryFailure(summed, stat === "network" ? undefined : drawn);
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
                            markers={summed.series?.markers}
                            threshold={stat === "network" ? undefined : thresholds[stat]}
                            loading={loading}
                            failure={failure}
                            picker={chooser && <LinesPicker servers={servers} picked={picked} onPick={setPicked} />}
                        />
                    )}
                </TabsPrimitive.Content>
            </section>
        </TabsPrimitive.Root>
    );
}

type SectionRead<T> = Pick<ReturnType<typeof useMonitoringRefresh>, "stale" | "failed" | "retry"> & { data?: T[] };

/** Why a read has nothing to show, and what tries it again. */
function ReadFailed({ read, thing }: { read: Pick<SectionRead<unknown>, "failed" | "retry">; thing: string }) {
    return <ErrorBlock presentation={presentFailure(read.failed?.error, { thing })} onRetry={read.retry} />;
}

/** Every Server in view, with its state for an admin; the same Servers the board above ranks. */
function ServersSection({
    rows,
    lines,
    view,
    range,
    stale,
    severalComputes,
    states,
}: {
    rows?: ServerRow[];
    lines: ServerLine[];
    view: MonitoringView;
    range: MetricRange;
    stale: boolean;
    severalComputes: boolean;
    states: { shown: boolean; loaded: boolean };
}) {
    const { stat, open, toggles } = view;
    return (
        <section className="section" aria-labelledby="monitoring-servers">
            <div className="section-head">
                <h2 id="monitoring-servers">Servers</h2>
                {rows && (
                    <span className="count">
                        {serverRowsFold(rows.length) ? `${rows.length} · ${busiestWords(stat)}` : rows.length}
                    </span>
                )}
                <div className="actions">
                    <RefreshNote stale={stale} />
                    <Link href="/compute" className="btn btn-ghost btn-sm focus-visible:focus-ring">
                        Manage Compute
                    </Link>
                </div>
            </div>
            {rows ? (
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
            ) : (
                <SkeletonRows label="Loading Servers" />
            )}
        </section>
    );
}

type SectionFold = { open: boolean; onToggle: () => void };

/** The count by a section's title, then the Servers it spans when they are more than the one chosen. */
function SectionCount({ count, across }: { count?: string; across?: string }) {
    const words = [count, across].filter(Boolean).join(" · ");
    return words ? <span className="count">{words}</span> : null;
}

/** The Apps of the Compute in view, which with one Server chosen are the Compute's, as an App's Replicas span it. */
function AppsSection({
    read,
    severalComputes,
    unreachable,
    across,
    open,
    onToggle,
}: {
    read: SectionRead<AppMonitoringUsageModel>;
    severalComputes: boolean;
    unreachable?: string;
    across?: string;
} & SectionFold) {
    const apps = read.data && busiestApps(read.data);
    return (
        <section className="section" aria-labelledby="monitoring-apps">
            <div className="section-head">
                <h2 id="monitoring-apps">Apps</h2>
                {apps && (
                    <SectionCount
                        count={apps.length > 0 ? `${apps.length} · busiest first` : undefined}
                        across={across}
                    />
                )}
                <div className="actions">
                    <RefreshNote stale={read.stale} />
                </div>
            </div>
            {read.failed ? (
                <ReadFailed read={read} thing="App usage" />
            ) : !apps ? (
                <SkeletonRows label="Loading Apps" />
            ) : apps.length === 0 ? (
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

/** The Volumes of the Compute in view. */
function VolumesSection({
    read,
    severalComputes,
    across,
    open,
    onToggle,
}: {
    read: SectionRead<VolumeUsage>;
    severalComputes: boolean;
    across?: string;
} & SectionFold) {
    const volumes = read.data && ownVolumes(read.data);
    return (
        <section className="section" aria-labelledby="monitoring-volumes">
            <div className="section-head">
                <h2 id="monitoring-volumes">Volumes</h2>
                {volumes && <SectionCount count={volumesCount(volumes)} across={across} />}
                <div className="actions">
                    <RefreshNote stale={read.stale} />
                </div>
            </div>
            {read.failed ? (
                <ReadFailed read={read} thing="Volume usage" />
            ) : !volumes ? (
                <SkeletonRows label="Loading Volumes" />
            ) : volumes.length === 0 ? (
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
