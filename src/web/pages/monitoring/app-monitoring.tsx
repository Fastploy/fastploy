import { IconBoxFilled } from "@tabler/icons-react";
import { memo } from "react";
import { environmentLabel } from "@/shared/format/environment";
import { formatBytes, formatCores, formatPercent } from "@/shared/format/number";
import type { AppMonitoringUsageModel } from "@/shared/model/app-monitoring-usage.model";
import { appPath } from "@/shared/utils/dashboard-paths.utils";
import AppStatusIndicator from "@/web/components/custom/app-status-indicator";
import { Link } from "@/web/components/ui/link";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { cn } from "@/web/lib/utils/utils";
import { replicaSummary, rowLimit } from "./monitoring-tables.utils";
import { TableMore } from "./table-more";

const CPU_TIP = "CPU in use, as a share of its Compute's CPU";
const UNMEASURED_TIP = "Not measured yet: the next reading of its Compute has it";

/** Usage the live sample has no figures for yet, as for an App just started: a dash, not an idle 0. */
function Unmeasured() {
    return (
        <span className="soft" title={UNMEASURED_TIP}>
            —
        </span>
    );
}

function CpuCell({ item }: { item: AppMonitoringUsageModel }) {
    if (!item.measured) return <Unmeasured />;
    return (
        <Tooltip delayDuration={200}>
            <TooltipTrigger asChild>
                <div className="bar" data-k="CPU">
                    <span className="meter">
                        <span style={{ width: `${Math.min(100, item.cpuUsagePercent)}%` }} />
                    </span>
                    <span className="tnum">{formatPercent(item.cpuUsagePercent)}</span>
                </div>
            </TooltipTrigger>
            <TooltipContent>
                <p>{formatCores(item.cpuUsage)}</p>
                <p className="tip-sub">Of {item.computeName}'s CPU</p>
            </TooltipContent>
        </Tooltip>
    );
}

type AppsTableProps = {
    apps: AppMonitoringUsageModel[];
    severalComputes: boolean;
    open: boolean;
    onToggle: () => void;
};

/** Every App the person may read, the busiest first: its state, Replicas, CPU and memory now. */
export const AppsTable = memo(function AppsTable({ apps, severalComputes, open, onToggle }: AppsTableProps) {
    const limit = rowLimit(apps.length, 10, open, onToggle);
    return (
        <div className="table-wrap">
            <table aria-label="Apps" className={cn("data-table m-table busy", !severalComputes && "one-compute")}>
                <thead>
                    <tr>
                        <th className="c-name">App</th>
                        <th>Status</th>
                        <th className="c-compute">Compute</th>
                        <th className="num c-replicas">Replicas</th>
                        <th className="c-cpu">
                            <Tooltip delayDuration={200}>
                                <TooltipTrigger asChild>
                                    <span className="cursor-help">CPU</span>
                                </TooltipTrigger>
                                <TooltipContent>{CPU_TIP}</TooltipContent>
                            </Tooltip>
                        </th>
                        <th className="num c-mem">Memory</th>
                    </tr>
                </thead>
                <tbody>
                    {apps.slice(0, limit.shown).map((item) => (
                        <tr key={item.appId}>
                            <td className="c-name">
                                <Link
                                    href={appPath({
                                        projectId: item.projectId,
                                        environmentId: item.environmentId,
                                        appId: item.appId,
                                    })}
                                    className="flex min-w-0 items-center gap-3 focus-visible:focus-ring"
                                >
                                    <span className="mark sm" aria-hidden="true">
                                        <IconBoxFilled />
                                    </span>
                                    <span className="stack-2">
                                        <span>{item.appName}</span>
                                        <span>
                                            {item.projectName} · {environmentLabel(item.environmentName)}
                                        </span>
                                    </span>
                                </Link>
                            </td>
                            <td className="st-cell">
                                <AppStatusIndicator appId={item.appId} appearance="word" />
                            </td>
                            <td className="soft c-compute">
                                <span className="truncate" title={`Compute ${item.computeName}`}>
                                    {item.computeName}
                                </span>
                            </td>
                            <td className="num c-replicas">{replicaSummary(item)}</td>
                            <td className="c-cpu">
                                <CpuCell item={item} />
                            </td>
                            <td className="num c-mem">
                                {item.measured ? formatBytes(item.ramUsageBytes) : <Unmeasured />}
                            </td>
                            <td className="m-line">
                                {item.measured ? <b>{formatBytes(item.ramUsageBytes)}</b> : <Unmeasured />} memory ·{" "}
                                {replicaSummary(item)} Replicas
                            </td>
                        </tr>
                    ))}
                    <TableMore limit={limit} noun="Apps" columns={6} />
                </tbody>
            </table>
        </div>
    );
});
