import { formatShortAgo } from "@/shared/format/date";
import { environmentLabel } from "@/shared/format/environment";
import { describeStatus } from "@/shared/status/registry";
import { appPath } from "@/shared/utils/dashboard-paths.utils";
import { DISK_USAGE_THRESHOLDS } from "@/shared/utils/disk-usage.utils";
import { SizeConverter } from "@/shared/utils/size-converter.utils";
import EmptyState from "@/web/components/custom/empty-state";
import { PageSection } from "@/web/components/custom/page-header";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { ServerUsageMeters } from "@/web/components/custom/usage-meter";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { LIST_ROW_LINK, ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { deploymentLogsHref } from "@/web/lib/utils/deployment-links.utils";
import { SUMMARY_ROWS } from "@/web/lib/utils/pagination.utils";
import { cn } from "@/web/lib/utils/utils";
import {
    type DeploymentGroup,
    failureReasons,
    groupDeployments,
    type OverviewAppUsage,
    type OverviewCompute,
    type OverviewDeployment,
} from "./overview.utils";

function ViewAll({ href }: { href: string }) {
    return (
        <Button variant="ghost" size="sm" asChild>
            <Link href={href}>View all</Link>
        </Button>
    );
}

/** The latest changes, one row per change: the Apps a push deployed together share its row. */
export function RecentDeploymentsSection({ deployments }: { deployments: OverviewDeployment[] }) {
    const groups = groupDeployments(deployments).slice(0, SUMMARY_ROWS);
    const reasons = failureReasons(groups.flatMap((group) => group.deployments));
    return (
        <PageSection title="Recent Deployments" actions={deployments.length > 0 && <ViewAll href="/deployments" />}>
            {groups.length === 0 ? (
                <EmptyState size="sm" icon={ProductIcon.deployment} title="No deployments yet" />
            ) : (
                <ListRowGroup>
                    {groups.map((group) => (
                        <DeploymentRow
                            key={group.id}
                            group={group}
                            reason={group.deployments.map(({ id }) => reasons.get(id)).find(Boolean)}
                        />
                    ))}
                </ListRowGroup>
            )}
        </PageSection>
    );
}

function DeploymentRow({ group, reason }: { group: DeploymentGroup; reason?: string }) {
    const { formatDateTime } = useDateFormat();
    const [deployment, ...others] = group.deployments;
    return (
        <ListRow interactive density="comfortable" className="relative">
            <StatusBadge object="deployment" status={deployment.status} className="w-24 shrink-0 justify-center" />
            <div className="min-w-0 flex-1">
                <p className="truncate text-copy-13 text-muted-foreground">
                    <Link
                        href={deploymentLogsHref({ ...deployment, deploymentId: deployment.id })}
                        className={cn("text-label-14 text-foreground", LIST_ROW_LINK)}
                    >
                        {deployment.appName}
                    </Link>
                    {others.map((other) => (
                        <span key={other.id}>
                            <span className="text-label-14 text-foreground">, </span>
                            <Link
                                href={deploymentLogsHref({ ...other, deploymentId: other.id })}
                                className="relative z-raised text-label-14 text-foreground hover:underline"
                            >
                                {other.appName}
                            </Link>
                        </span>
                    ))}
                    {` · ${deployment.projectName} · ${environmentLabel(deployment.environmentName)}`}
                </p>
                {deployment.title && (
                    <p className="truncate text-copy-13 text-muted-foreground" title={deployment.title}>
                        {deployment.title}
                    </p>
                )}
                {reason && (
                    <p className="truncate text-copy-13 text-danger" title={reason}>
                        {reason}
                    </p>
                )}
            </div>
            {deployment.source && (
                <span
                    className="max-w-24 shrink-0 truncate font-mono text-copy-13 text-tertiary max-md:hidden"
                    title={deployment.source}
                >
                    {deployment.source}
                </span>
            )}
            <span
                className="w-16 shrink-0 whitespace-nowrap text-right font-mono text-copy-13 tabular-nums text-muted-foreground"
                title={formatDateTime(deployment.createdAt)}
            >
                {formatShortAgo(deployment.createdAt)}
            </span>
        </ListRow>
    );
}

export function ComputeSection({ computes }: { computes: OverviewCompute[] }) {
    return (
        <PageSection title="Compute" actions={computes.length > SUMMARY_ROWS && <ViewAll href="/compute" />}>
            <div className="flex flex-col gap-3">
                {computes.slice(0, SUMMARY_ROWS).map((compute) => (
                    <ComputeCard key={compute.id} compute={compute} />
                ))}
            </div>
        </PageSection>
    );
}

/** A Compute's name and state in words, then each Server's CPU, memory and disk. */
function ComputeCard({ compute }: { compute: OverviewCompute }) {
    const servers = compute.servers ?? [];
    return (
        <div className="divide-y overflow-hidden rounded-lg border">
            <div className="relative space-y-1 p-4 transition-colors duration-fast hover:bg-surface-hover">
                <p className="flex min-w-0 items-center gap-2">
                    {computeHealthDot(compute)}
                    <Link
                        href={`/compute/${compute.id}`}
                        className={cn("min-w-0 truncate text-label-14 text-foreground", LIST_ROW_LINK)}
                        title={compute.name}
                    >
                        {compute.name}
                    </Link>
                </p>
                <p className="text-copy-13 text-muted-foreground">{computeHealthSummary(compute)}</p>
            </div>
            {servers.length > 1
                ? servers.slice(0, SUMMARY_ROWS).map((server) => (
                      <div key={server.name} className="space-y-2 px-4 py-3">
                          <p className="truncate font-mono text-label-13 text-foreground" title={server.name}>
                              {server.name}
                          </p>
                          <ServerUsageMeters usage={server} diskThresholds={DISK_USAGE_THRESHOLDS} />
                      </div>
                  ))
                : compute.usage && (
                      <div className="px-4 py-3">
                          <ServerUsageMeters usage={compute.usage} diskThresholds={DISK_USAGE_THRESHOLDS} />
                      </div>
                  )}
        </div>
    );
}

/** A dot only when something is off: the words beside it say what, as the Compute page does. */
function computeHealthDot(compute: OverviewCompute) {
    const { tone, label } = describeStatus("compute", compute.status);
    if (tone === "success") return null;
    return (
        <span
            role="img"
            aria-label={label}
            className={cn("size-2 shrink-0 rounded-full", tone === "destructive" ? "bg-danger" : "bg-warning")}
        />
    );
}

/** "4 Servers · survives losing 1 Server", or what needs attention. */
function computeHealthSummary(compute: OverviewCompute) {
    const { label, tone } = describeStatus("compute", compute.status);
    if (tone !== "success") return label;
    const servers = compute.serverCount;
    const apps = `${compute.appCount} ${compute.appCount === 1 ? "App" : "Apps"}`;
    if (servers === undefined) return apps;
    return [`${servers} ${servers === 1 ? "Server" : "Servers"}`, compute.resilience ?? apps].join(" · ");
}

/** "0.4%", or "<0.1%" for an App that is idle but running. */
function formatCpu(percent: number) {
    return percent > 0 && percent < 0.1 ? "<0.1%" : `${percent.toFixed(1)}%`;
}

/** "389 MB", "1.2 GB": whole megabytes, one decimal from a gigabyte. */
function formatMemory(bytes: number) {
    return SizeConverter.convertBytesToReadableSize(bytes, bytes >= 1024 ** 3 ? 1 : 0);
}

export function BusiestAppsSection({ apps }: { apps: OverviewAppUsage[] }) {
    return (
        <PageSection title="Busiest Apps" fact="CPU · memory now" actions={<ViewAll href="/monitoring" />}>
            <ListRowGroup>
                {apps.slice(0, SUMMARY_ROWS).map((app) => (
                    <ListRow key={app.appId} interactive className="relative">
                        <p className="min-w-0 flex-1 truncate text-copy-13 text-muted-foreground">
                            <Link href={appPath(app)} className={cn("text-label-14 text-foreground", LIST_ROW_LINK)}>
                                {app.appName}
                            </Link>
                            {` · ${app.projectName}`}
                        </p>
                        <span className="w-14 shrink-0 text-right font-mono text-copy-13 tabular-nums" title="CPU">
                            {formatCpu(app.cpuUsagePercent)}
                        </span>
                        <span
                            className="w-16 shrink-0 text-right font-mono text-copy-13 tabular-nums text-muted-foreground"
                            title="Memory"
                        >
                            {formatMemory(app.ramUsageBytes)}
                        </span>
                    </ListRow>
                ))}
            </ListRowGroup>
        </PageSection>
    );
}
