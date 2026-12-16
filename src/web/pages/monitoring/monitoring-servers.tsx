import { memo } from "react";
import type { MetricRange } from "@/shared/model/metrics.model";
import { Link } from "@/web/components/ui/link";
import { cn } from "@/web/lib/utils/utils";
import {
    pointShare,
    rangeWords,
    SERVER_ROWS_SHOWN,
    SERVER_STATE_WORDS,
    type ServerFacts,
    type ServerRow,
    type ShareStat,
    STAT_NAMES,
    serverSize,
    shareOf,
    shareTone,
    type UsageStat,
} from "./monitoring.utils";
import { rowLimit } from "./monitoring-tables.utils";
import { ShareMeter } from "./share-meter";
import { Spark } from "./spark";
import { TableMore } from "./table-more";
import type { ServerLine } from "./use-server-lines";

/** A share as the design's meter cell: a thin bar and its number, amber or red past its level. */
function MeterCell({ label, share, stat }: { label: string; share?: number; stat: ShareStat }) {
    return (
        <div className="meter-cell" data-k={label}>
            {share === undefined ? (
                <span className="nodata">No data</span>
            ) : (
                <ShareMeter share={share} tone={shareTone(share, stat)} />
            )}
        </div>
    );
}

/** The board's measure over its range; a Server whose history isn't read, or that reports nothing, has none. */
function SparkCell({
    row,
    line,
    stat,
    range,
}: {
    row: ServerRow;
    line?: ServerLine;
    stat: ShareStat;
    range: MetricRange;
}) {
    if (!row.usage || !line) return <span className="nodata">–</span>;
    if (!line.points) return <span className="skel spark-skel" />;
    return (
        <div className="spark-cell">
            <Spark
                values={line.points.map((point) => pointShare(point, stat))}
                max={100}
                fit={stat === "disk"}
                tone={shareTone(shareOf(row.usage, stat), stat)}
                label={`${STAT_NAMES[stat]}, ${rangeWords(range)}`}
            />
        </div>
    );
}

/** Online, Offline or Lost, as the Compute page says it; a skeleton of the same width until the Compute answers. */
function StatusCell({ facts }: { facts?: ServerFacts | null }) {
    if (facts === undefined) return <span className="skel status-skel" />;
    if (facts === null) return <span className="nodata">–</span>;
    return (
        <span className="status">
            <span className={cn("dot", facts.state === "online" ? "ok" : "danger")} />
            {SERVER_STATE_WORDS[facts.state]}
        </span>
    );
}

type ServersTableProps = {
    rows: ServerRow[];
    lines: ServerLine[];
    stat: UsageStat;
    range: MetricRange;
    severalComputes: boolean;
    /** Whether the Status column shows: only for a person who may read the Compute pages. */
    states: boolean;
    /** Whether the Compute pages have answered; until then each Status cell is a skeleton. */
    statesLoaded: boolean;
    open: boolean;
    onToggle: () => void;
};

/** Each Server in view as it is now, its share bars, a sparkline of the board's measure, and its state. */
export const ServersTable = memo(function ServersTable({
    rows,
    lines,
    stat,
    range,
    severalComputes,
    states,
    statesLoaded,
    open,
    onToggle,
}: ServersTableProps) {
    // The network has no share per Server, so its tab's sparklines follow CPU.
    const sparkStat: ShareStat = stat === "network" ? "cpu" : stat;
    const lineOf = new Map(lines.map((line) => [line.key, line]));
    const limit = rowLimit(rows.length, SERVER_ROWS_SHOWN, open, onToggle);
    return (
        <div className="table-wrap">
            <table aria-label="Servers" className={cn("data-table m-table srv", !severalComputes && "one-compute")}>
                <thead>
                    <tr>
                        <th className="c-name">Server</th>
                        <th className="c-compute">Compute</th>
                        <th>CPU</th>
                        <th>Memory</th>
                        <th>Disk</th>
                        <th className="c-spark">
                            {STAT_NAMES[sparkStat]}, {rangeWords(range)}
                        </th>
                        {states && <th className="c-status">Status</th>}
                    </tr>
                </thead>
                <tbody>
                    {rows.slice(0, limit.shown).map((row) => (
                        <tr key={row.key}>
                            <td className="c-name">
                                <Link
                                    href={`/compute/${row.computeId}`}
                                    className="stack-2 focus-visible:focus-ring"
                                    aria-label={`${row.name}, open its Compute`}
                                >
                                    <span>{row.name}</span>
                                    <span>{row.usage ? serverSize(row.usage) : (row.facts?.size ?? "No data")}</span>
                                </Link>
                            </td>
                            <td className="soft c-compute">
                                <span className="truncate">{row.computeName}</span>
                            </td>
                            <td>
                                <MeterCell label="CPU" share={row.usage && shareOf(row.usage, "cpu")} stat="cpu" />
                            </td>
                            <td>
                                <MeterCell
                                    label="Memory"
                                    share={row.usage && shareOf(row.usage, "memory")}
                                    stat="memory"
                                />
                            </td>
                            <td>
                                <MeterCell label="Disk" share={row.usage && shareOf(row.usage, "disk")} stat="disk" />
                            </td>
                            <td className="c-spark">
                                <SparkCell row={row} line={lineOf.get(row.key)} stat={sparkStat} range={range} />
                            </td>
                            {states && (
                                <td className="c-status">
                                    <StatusCell facts={statesLoaded ? (row.facts ?? null) : undefined} />
                                </td>
                            )}
                        </tr>
                    ))}
                    <TableMore limit={limit} noun="Servers" columns={states ? 7 : 6} />
                </tbody>
            </table>
        </div>
    );
});
