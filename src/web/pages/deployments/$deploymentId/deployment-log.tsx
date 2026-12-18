import { IconDownloadFilled as Download, IconTextWrap as Wrap } from "@tabler/icons-react";
import { type ReactNode, type RefObject, useMemo, useState } from "react";
import { formatNumber } from "@/shared/format/number";
import type { ParsedAppLogLine } from "@/shared/utils/app-log.utils";
import { LogGridLines } from "@/web/components/custom/log-lines";
import { SearchInput } from "@/web/components/custom/search-input";
import { Button } from "@/web/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useAutoScroll } from "@/web/lib/hooks/use-auto-scroll";
import { connectionLabels, MAX_BUILD_LOG_LINES } from "@/web/lib/hooks/use-deployment-log-stream";
import { downloadLogs } from "@/web/lib/utils/log-download";
import { cn } from "@/web/lib/utils/utils";
import { logText, searchLog } from "./deployment-page.utils";

type Connection = keyof typeof connectionLabels;

/** An icon button named on hover, as the redesign's log head draws its two. */
function HeadButton({
    label,
    pressed,
    onClick,
    children,
}: {
    label: string;
    pressed?: boolean;
    onClick: () => void;
    children: ReactNode;
}) {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <Button variant="ghost" size="icon-sm" aria-label={label} aria-pressed={pressed} onClick={onClick}>
                    {children}
                </Button>
            </TooltipTrigger>
            <TooltipContent>{label}</TooltipContent>
        </Tooltip>
    );
}

function placeholder(search: string, connection: Connection, active: boolean) {
    if (search.trim()) return `No lines match “${search.trim()}”`;
    if (connection === "connecting") return "Loading the log…";
    return active ? "Waiting for logs…" : "This Deployment wrote no log.";
}

/** The line count, which says so when the page holds only the newest lines of a longer log. */
function countText(count: number, trimmed: boolean) {
    const lines = `${formatNumber(count)} ${count === 1 ? "line" : "lines"}`;
    return trimmed ? `Last ${lines}` : lines;
}

/**
 * A Deployment's build and deploy log, which streams in while it runs: search, line wrap and a download of the lines as
 * the Compute wrote them. The page holds a log's newest `MAX_BUILD_LOG_LINES`, and the count and the download say so
 * once a log outgrows them. A Deployment under way follows its newest line until the reader scrolls up; a finished one
 * opens at the top.
 */
export function DeploymentLog({
    title,
    lines,
    raw,
    trimmed,
    connection,
    active,
    fileName,
    logRef,
    search,
    onSearch,
}: {
    title: string;
    /** The lines shown, in plain words unless technical details are on. */
    lines: ParsedAppLogLine[];
    /** The lines held, as the Compute wrote them, for the download. */
    raw: ParsedAppLogLine[];
    trimmed: boolean;
    connection: Connection;
    active: boolean;
    fileName: string;
    logRef: RefObject<HTMLDivElement | null>;
    search: string;
    onSearch: (search: string) => void;
}) {
    const [wrap, setWrap] = useState(true);
    const shown = useMemo(() => searchLog(lines, search), [lines, search]);
    const count = lines.filter((line) => line.message.trim() !== "").length;
    // While it runs, the connection says whether new lines still arrive; a finished log ends its stream on purpose.
    const state = active ? connectionLabels[connection] : undefined;
    const onScroll = useAutoScroll(logRef, active && shown.length > 0 ? shown : undefined);
    const download = trimmed ? `Download the last ${formatNumber(MAX_BUILD_LOG_LINES)} lines` : "Download full log";

    return (
        <section aria-labelledby="deployment-log-title">
            <div className="log-head">
                <h2 id="deployment-log-title">{title}</h2>
                <span className="count">
                    {countText(count, trimmed)}
                    {state && <span className="sep-dot">{state}</span>}
                </span>
                <div className="end">
                    <SearchInput
                        aria-label="Search the log"
                        placeholder="Search this log"
                        value={search}
                        onChange={(event) => onSearch(event.target.value)}
                        containerClassName="search"
                    />
                    <HeadButton label="Wrap lines" pressed={wrap} onClick={() => setWrap(!wrap)}>
                        <Wrap aria-hidden="true" />
                    </HeadButton>
                    <HeadButton label={download} onClick={() => downloadLogs(logText(raw), fileName)}>
                        <Download aria-hidden="true" />
                    </HeadButton>
                </div>
            </div>
            <div
                ref={logRef}
                onScroll={onScroll}
                className={cn("logs", !wrap && "wrap-off")}
                role="log"
                aria-label={title}
            >
                <LogGridLines lines={shown} placeholder={placeholder(search, connection, active)} />
            </div>
        </section>
    );
}
