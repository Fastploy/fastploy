import {
    IconCopyFilled as CopyIcon,
    IconDownloadFilled as DownloadIcon,
    IconAdjustmentsHorizontalFilled as MixerHorizontalIcon,
    IconPlayerPauseFilled as PauseIcon,
    IconPlayerPlayFilled as PlayIcon,
} from "@tabler/icons-react";
import { memo, type ReactNode, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { formatNumber } from "@/shared/format/number";
import { type AppLogLevel, appLogLevels } from "@/shared/utils/app-log.utils";
import { SearchInput } from "@/web/components/custom/search-input";
import { Button } from "@/web/components/ui/button";
import { Checkbox } from "@/web/components/ui/checkbox";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { Label } from "@/web/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/web/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/web/components/ui/select";
import { Switch } from "@/web/components/ui/switch";
import { useAutoScroll } from "@/web/lib/hooks/use-auto-scroll";
import { type LogSource, type StreamedLogLine, useReplicaLogStream } from "@/web/lib/hooks/use-replica-log-stream";
import { downloadLogs } from "@/web/lib/utils/log-download";
import { cn } from "@/web/lib/utils/utils";
import { CONSOLE_SURFACE_STYLE } from "./console-surface";
import { LogLines } from "./log-lines";

const LEVEL_NAMES: Record<AppLogLevel, string> = {
    error: "Error",
    warning: "Warning",
    success: "Success",
    info: "Info",
    debug: "Debug",
};

const NO_REPLICAS: readonly LogSource[] = [];

const lineCountOptions = [100, 300, 500, 1_000, 5_000] as const;
const timeRangeOptions = [
    { label: "All time", value: "all", seconds: undefined },
    { label: "Last hour", value: "1h", seconds: 3_600 },
    { label: "Last 6 hours", value: "6h", seconds: 21_600 },
    { label: "Last 24 hours", value: "24h", seconds: 86_400 },
    { label: "Last 7 days", value: "7d", seconds: 604_800 },
    { label: "Last 30 days", value: "30d", seconds: 2_592_000 },
] as const;

/**
 * Its props are primitives, or controls the parent keeps the same between renders, so a parent's clock or poll does
 * not render thousands of lines again.
 */
export default memo(function LogsStreamed({
    replicas = NO_REPLICAS,
    fullHeight = false,
    linesCount = 100,
    lead,
    tools,
}: {
    /** The Replicas it reads, as one log in time order when there are several; none streams nothing. */
    replicas?: readonly LogSource[];
    fullHeight?: boolean;
    linesCount?: number;
    /** Controls ahead of the search on the console's bar, such as which Replica it reads. */
    lead?: ReactNode;
    /** Controls at the bar's end, after export, such as the Replica's terminal. */
    tools?: ReactNode;
}) {
    const filters = useLogFilters(linesCount);
    const [search, setSearch] = useState("");
    const deferredSearch = useDeferredValue(search);
    const [showTimestamps, setShowTimestamps] = useState(true);
    const { lines, bufferedLineCount, isPaused, togglePaused, ...stream } = useReplicaLogStream({
        replicas,
        lineCount: filters.lineCount,
        sinceSeconds: timeRangeOptions.find(({ value }) => value === filters.timeRange)?.seconds,
    });

    const filteredLogs = useMemo(
        () => filterLogs(lines, deferredSearch, filters.selectedLevels),
        [lines, deferredSearch, filters.selectedLevels],
    );
    const consoleRef = useRef<HTMLDivElement>(null);
    // Keyed on the newest line, not the count: a full buffer keeps its length as lines arrive.
    const onScroll = useAutoScroll(consoleRef, filteredLogs.at(-1)?.id);
    const exportText = () => textForExport(filteredLogs, showTimestamps);

    return (
        <div className={cn("flex min-h-0 flex-col gap-3", fullHeight && "h-full flex-1")}>
            {/* Search is the everyday tool; everything that narrows or reshapes the stream sits behind Filters. */}
            <div className="flex flex-wrap items-center gap-2">
                {lead}
                <SearchInput
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    placeholder="Search logs…"
                    containerClassName="h-8 min-w-0 flex-1 md:max-w-[320px]"
                    className="text-xs"
                />
                <LogFilters
                    filters={filters}
                    showTimestamps={showTimestamps}
                    onShowTimestampsChange={setShowTimestamps}
                />
                <LogActions
                    canExport={filteredLogs.length > 0}
                    exportText={exportText}
                    isPaused={isPaused}
                    onTogglePaused={togglePaused}
                    onDownload={() =>
                        downloadLogs(exportText(), replicas.length === 1 ? replicas[0]?.replicaId : undefined)
                    }
                />
                {tools}
            </div>

            {isPaused && (
                <div className="rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">
                    Log display paused{bufferedLineCount ? ` · ${bufferedLineCount} new lines buffered` : ""}
                </div>
            )}

            <div
                ref={consoleRef}
                onScroll={onScroll}
                style={CONSOLE_SURFACE_STYLE}
                className={cn(
                    "console-surface min-h-0 overflow-auto rounded-lg border border-border p-3 font-mono text-copy-13 leading-relaxed",
                    fullHeight ? "flex-1" : "h-[400px]",
                )}
                aria-live="polite"
                aria-label="Application logs"
                role="log"
            >
                <LogLines
                    lines={filteredLogs}
                    showTimestamps={showTimestamps}
                    placeholder={stream.isLoading ? "Connecting to log stream…" : "No logs match these filters."}
                />
            </div>
            <LogStreamStatus stream={stream} visibleLines={filteredLogs.length} />
        </div>
    );
});

/** The lines the console shows and counts: a blank line shows nothing (`LogLines`), so it is not counted either. */
function filterLogs(logs: StreamedLogLine[], search: string, levels: Set<AppLogLevel>) {
    const query = search.trim().toLocaleLowerCase();
    return logs.filter(
        (line) =>
            line.message.trim() !== "" &&
            (levels.size === 0 || levels.has(line.level)) &&
            (!query || line.message.toLocaleLowerCase().includes(query)),
    );
}

/** Built when someone copies or downloads, not on every line that streams in. */
function textForExport(lines: StreamedLogLine[], showTimestamps: boolean) {
    return lines
        .map(
            (line) =>
                `${showTimestamps && line.rawTimestamp ? `${line.rawTimestamp} ` : ""}${line.source ? `[${line.source.name}] ` : ""}${line.message}`,
        )
        .join("\n");
}

/** The filters that change what the stream fetches or shows: levels, line limit and time range. */
function useLogFilters(defaultLineCount: number) {
    const [lineCount, setLineCount] = useState(defaultLineCount);
    const [timeRange, setTimeRange] = useState<(typeof timeRangeOptions)[number]["value"]>("all");
    const [selectedLevels, setSelectedLevels] = useState<Set<AppLogLevel>>(new Set());
    return {
        lineCount,
        setLineCount,
        timeRange,
        setTimeRange,
        selectedLevels,
        activeCount: selectedLevels.size + (lineCount !== defaultLineCount ? 1 : 0) + (timeRange !== "all" ? 1 : 0),
        toggleLevel: (level: AppLogLevel) =>
            setSelectedLevels((current) => {
                const next = new Set(current);
                if (next.has(level)) next.delete(level);
                else next.add(level);
                return next;
            }),
        reset: () => {
            setSelectedLevels(new Set());
            setLineCount(defaultLineCount);
            setTimeRange("all");
        },
    };
}

function LogFilters({
    filters,
    showTimestamps,
    onShowTimestampsChange,
}: {
    filters: ReturnType<typeof useLogFilters>;
    showTimestamps: boolean;
    onShowTimestampsChange: (show: boolean) => void;
}) {
    return (
        <Popover>
            <PopoverTrigger asChild>
                <Button variant="outline" size="sm" className="h-8 shrink-0">
                    <MixerHorizontalIcon />
                    <span className="hidden md:inline">Filters</span>
                    {filters.activeCount > 0 && (
                        <span className="rounded-sm bg-surface-active px-1 text-label-12 tabular-nums">
                            {filters.activeCount}
                        </span>
                    )}
                </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-64 space-y-4 p-3">
                <div className="space-y-1">
                    <p className="px-2 text-label-12 text-muted-foreground">Level</p>
                    {appLogLevels.map((level) => (
                        <label
                            key={level}
                            htmlFor={`log-level-${level}`}
                            className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-2 text-xs hover:bg-accent"
                        >
                            <Checkbox
                                id={`log-level-${level}`}
                                checked={filters.selectedLevels.has(level)}
                                onCheckedChange={() => filters.toggleLevel(level)}
                            />
                            {LEVEL_NAMES[level]}
                        </label>
                    ))}
                </div>
                <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1">
                        <p className="text-label-12 text-muted-foreground">Lines</p>
                        <Select
                            value={String(filters.lineCount)}
                            onValueChange={(value) => filters.setLineCount(Number(value))}
                        >
                            <SelectTrigger className="h-8 text-xs" aria-label="Log line limit">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                {lineCountOptions.map((count) => (
                                    <SelectItem key={count} value={String(count)}>
                                        {formatNumber(count)}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    </div>
                    <div className="space-y-1">
                        <p className="text-label-12 text-muted-foreground">Range</p>
                        <Select
                            value={filters.timeRange}
                            onValueChange={(value) => filters.setTimeRange(value as typeof filters.timeRange)}
                        >
                            <SelectTrigger className="h-8 text-xs" aria-label="Log time range">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                {timeRangeOptions.map((range) => (
                                    <SelectItem key={range.value} value={range.value}>
                                        {range.label}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    </div>
                </div>
                <div className="flex items-center justify-between gap-2">
                    <Label htmlFor="log-show-timestamps" className="text-xs">
                        Show timestamps
                    </Label>
                    <Switch
                        id="log-show-timestamps"
                        checked={showTimestamps}
                        onCheckedChange={onShowTimestampsChange}
                    />
                </div>
                {filters.activeCount > 0 && (
                    <Button variant="ghost" size="sm" className="w-full" onClick={filters.reset}>
                        Reset filters
                    </Button>
                )}
            </PopoverContent>
        </Popover>
    );
}

type StreamState = Omit<
    ReturnType<typeof useReplicaLogStream>,
    "lines" | "bufferedLineCount" | "isPaused" | "togglePaused"
>;

/** How long a stream may stay unanswered before the console says so and offers to try again. */
const SLOW_CONNECT_MS = 8_000;

function streamLabel({ isConnected, isReconnecting, isLoading }: StreamState, slow: boolean) {
    if (isConnected) return "Live stream connected";
    if (isLoading) return slow ? "Still connecting to the log stream" : "Connecting…";
    return isReconnecting ? "Reconnecting…" : "Log stream disconnected";
}

/** Whether `waiting` has held for `ms`, starting over each time it begins again. */
function useWaitedLong(waiting: boolean, ms: number) {
    const [long, setLong] = useState(false);
    const [was, setWas] = useState(waiting);
    if (was !== waiting) {
        setWas(waiting);
        setLong(false);
    }
    useEffect(() => {
        if (!waiting) return;
        const timer = setTimeout(() => setLong(true), ms);
        return () => clearTimeout(timer);
    }, [waiting, ms]);
    return waiting && long;
}

/**
 * Whether lines still arrive, and in a console that reads several Replicas, which of them stopped streaming. Reconnect
 * starts every stream that ended again, and tries again now those still connecting or waiting to retry; a first
 * connection is given `SLOW_CONNECT_MS` before it is offered.
 */
function LogStreamStatus({ stream, visibleLines }: { stream: StreamState; visibleLines: number }) {
    const stopped = stream.disconnected.map((replica) => replica.name ?? replica.replicaId);
    const slow = useWaitedLong(stream.isLoading, SLOW_CONNECT_MS);
    const canReconnect = stream.isLoading ? slow : !stream.isConnected || stopped.length > 0;
    return (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span
                aria-hidden="true"
                className={cn("size-2 rounded-full", stream.isConnected ? "bg-success" : "bg-muted-foreground")}
            />
            {streamLabel(stream, slow)}
            <span aria-hidden="true">·</span>
            <span>
                {formatNumber(visibleLines)} {visibleLines === 1 ? "line" : "lines"}
            </span>
            {stopped.length > 0 && (
                <>
                    <span aria-hidden="true">·</span>
                    <span className="text-warning">{stopped.join(", ")} stopped streaming</span>
                </>
            )}
            {canReconnect && (
                <Button variant="ghost" size="sm" onClick={stream.reconnect}>
                    Reconnect
                </Button>
            )}
        </div>
    );
}
function LogActions({
    canExport,
    exportText,
    isPaused,
    onTogglePaused,
    onDownload,
}: {
    canExport: boolean;
    exportText: () => string;
    isPaused: boolean;
    onTogglePaused: () => void;
    onDownload: () => void;
}) {
    const copyLogs = async () => {
        try {
            await navigator.clipboard.writeText(exportText());
            toast.success("Logs copied");
        } catch {
            toast.error("Unable to copy logs.");
        }
    };

    return (
        <div className="flex shrink-0 items-center gap-1">
            <Button
                variant="outline"
                size="icon"
                className="size-8"
                aria-label={isPaused ? "Resume log stream" : "Pause log stream"}
                title={isPaused ? "Resume" : "Pause"}
                onClick={onTogglePaused}
            >
                {isPaused ? <PlayIcon /> : <PauseIcon />}
            </Button>
            <DropdownMenu>
                <DropdownMenuTrigger asChild>
                    <Button
                        variant="outline"
                        size="icon"
                        className="size-8"
                        aria-label="Export logs"
                        disabled={!canExport}
                    >
                        <DownloadIcon />
                    </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                    <DropdownMenuItem onClick={() => void copyLogs()}>
                        <CopyIcon /> Copy visible lines
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={onDownload}>
                        <DownloadIcon /> Download .txt
                    </DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
        </div>
    );
}
