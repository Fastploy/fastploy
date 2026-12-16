import { IconCircleCheckFilled, IconCircleXFilled } from "@tabler/icons-react";
import { environmentLabel } from "@/shared/format/environment";
import type { DeploymentStatus } from "@/shared/model/deployment-info.model";
import { describeStatus } from "@/shared/status/registry";
import { appPath } from "@/shared/utils/dashboard-paths.utils";
import { SizeConverter } from "@/shared/utils/size-converter.utils";
import EmptyState from "@/web/components/custom/empty-state";
import { MoreRows } from "@/web/components/custom/more-rows";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { LIST_ROW_LINK } from "@/web/components/ui/list-row";
import { Loader } from "@/web/components/ui/loader";
import { Progress } from "@/web/components/ui/progress";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import type { AppState } from "@/web/lib/utils/app-state.utils";
import { deploymentLogsHref } from "@/web/lib/utils/deployment-links.utils";
import { SUMMARY_ROWS } from "@/web/lib/utils/pagination.utils";
import { usageTextClass, usageTone } from "@/web/lib/utils/usage-tone.utils";
import { cn } from "@/web/lib/utils/utils";
import {
    computeRollup,
    type DeploymentGroup,
    failureReasons,
    groupDeployments,
    type OverviewAppUsage,
    type OverviewCompute,
    type OverviewDeployment,
    USAGE_LEVELS,
} from "./overview.utils";

/** A section's head as the design draws it: its title, a count or fact, and a link to the whole list. */
function SectionHead({
    id,
    title,
    fact,
    all,
}: {
    id: string;
    title: string;
    fact?: React.ReactNode;
    all?: { href: string; label: string };
}) {
    return (
        <div className="section-head">
            <h2 id={id}>{title}</h2>
            {fact}
            {all && (
                <div className="actions">
                    <Button variant="ghost" size="sm" asChild>
                        <Link href={all.href}>{all.label}</Link>
                    </Button>
                </div>
            )}
        </div>
    );
}

/** The latest changes, one row per change: the Apps a push deployed together share its row. */
export function RecentDeploymentsSection({ deployments }: { deployments: OverviewDeployment[] }) {
    const groups = groupDeployments(deployments).slice(0, SUMMARY_ROWS);
    const reasons = failureReasons(groups.flatMap((group) => group.deployments));
    return (
        <section aria-labelledby="overview-deployments">
            <SectionHead
                id="overview-deployments"
                title="Recent Deployments"
                all={deployments.length > 0 ? { href: "/deployments", label: "All Deployments" } : undefined}
            />
            {groups.length === 0 ? (
                <EmptyState size="sm" icon={ProductIcon.deployment} title="No deployments yet" />
            ) : (
                <div className="list-group">
                    {groups.map((group) => (
                        <DeploymentRow
                            key={group.id}
                            group={group}
                            reason={group.deployments.map(({ id }) => reasons.get(id)).find(Boolean)}
                        />
                    ))}
                </div>
            )}
        </section>
    );
}

/** A Deployment's state as the row's glyph: the Loader while it runs, a tick once live, a cross when it failed. */
function DeploymentGlyph({ status, reason }: { status: string; reason?: string }) {
    const { label, tone, busy } = describeStatus("deployment", status);
    const glyph = busy ? (
        <Loader />
    ) : tone === "destructive" ? (
        <IconCircleXFilled className="size-4 text-danger-text" aria-hidden="true" />
    ) : tone === "success" ? (
        <IconCircleCheckFilled className="size-4 text-ok-text" aria-hidden="true" />
    ) : (
        <span className="dot off" />
    );
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                {/* A button, so the failure's reason is in reach of the keyboard as of the pointer. */}
                <button
                    type="button"
                    className="glyph relative z-raised rounded-sm focus-visible:focus-ring"
                    aria-label={reason ? `${label}: ${reason}` : label}
                >
                    {glyph}
                </button>
            </TooltipTrigger>
            <TooltipContent>
                {label}
                {reason && <span className="tip-sub">{reason}</span>}
            </TooltipContent>
        </Tooltip>
    );
}

function DeploymentRow({ group, reason }: { group: DeploymentGroup; reason?: string }) {
    const [deployment, ...others] = group.deployments;
    return (
        <div className="dep">
            <DeploymentGlyph status={deployment.status} reason={reason} />
            <span className="who-app">
                <span className="mark sm">
                    <ProductIcon.app aria-hidden="true" />
                </span>
                <span className="stack-2">
                    <span className="truncate">
                        <Link
                            href={deploymentLogsHref({ ...deployment, deploymentId: deployment.id })}
                            className={LIST_ROW_LINK}
                        >
                            {deployment.appName}
                        </Link>
                        {others.map((other) => (
                            <span key={other.id}>
                                {", "}
                                <Link
                                    href={deploymentLogsHref({ ...other, deploymentId: other.id })}
                                    className="relative z-raised hover:underline"
                                >
                                    {other.appName}
                                </Link>
                            </span>
                        ))}
                    </span>
                    <span className="truncate">
                        {deployment.projectName} · {environmentLabel(deployment.environmentName)}
                    </span>
                </span>
            </span>
            <span className="msg" title={deployment.title ?? reason}>
                {deployment.title ?? reason}
            </span>
            <span className="sha" title={deployment.source ?? undefined}>
                {deployment.source}
            </span>
            <RelativeTime at={deployment.createdAt} short className="when" />
        </div>
    );
}

export function ComputeSection({ computes }: { computes: OverviewCompute[] }) {
    return (
        <section aria-labelledby="overview-compute">
            <SectionHead id="overview-compute" title="Compute" all={{ href: "/compute", label: "All Compute" }} />
            <div className="flex flex-col gap-3">
                {computes.slice(0, SUMMARY_ROWS).map((compute) => (
                    <ComputeCard key={compute.id} compute={compute} />
                ))}
            </div>
        </section>
    );
}

/** A Compute's name, its Servers and failover in words, its state, then each Server's CPU, memory and disk. */
function ComputeCard({ compute }: { compute: OverviewCompute }) {
    const rollup = computeRollup(compute);
    const servers = compute.servers ?? [];
    return (
        <div className="list-group">
            <Link href={`/compute/${compute.id}`} className="compute-head">
                <span className="stack-2 grow min-w-0 flex-1">
                    <span className="truncate">{compute.name}</span>
                    <span className="truncate">{computeHealthSummary(compute)}</span>
                </span>
                <span className={cn("status", rollup.tone === "danger" && "danger-text")}>
                    <span className={cn("dot", rollup.tone)} />
                    {rollup.text}
                </span>
            </Link>
            {servers.length > 0 && (
                <div className="server-lines">
                    <MoreRows
                        limit={3}
                        noun="Servers"
                        rows={servers.map((server) => <ServerLine key={server.name} server={server} />)}
                    />
                </div>
            )}
        </div>
    );
}

type ServerUsage = NonNullable<OverviewCompute["servers"]>[number];

function ServerLine({ server }: { server: ServerUsage }) {
    return (
        <div className="server-line">
            <span className="name truncate" title={server.name}>
                {server.name}
            </span>
            <UsageMeter label="CPU" percent={server.cpuPercent} thresholds={USAGE_LEVELS.cpuPercent} />
            <UsageMeter label="Memory" percent={server.ramPercent} thresholds={USAGE_LEVELS.ramPercent} />
            <UsageMeter label="Disk" percent={server.diskPercent} thresholds={USAGE_LEVELS.diskPercent} />
        </div>
    );
}

/** "CPU 31%" over a thin bar, which takes the warn colour only at or past its level. */
function UsageMeter({
    label,
    percent,
    thresholds,
}: {
    label: string;
    percent?: number;
    thresholds: { warn: number; critical: number };
}) {
    return (
        <div>
            <div className="mlabel">
                {label}{" "}
                <b className={percent === undefined ? undefined : usageTextClass(percent, thresholds)}>
                    {percent === undefined ? "—" : `${Math.round(percent)}%`}
                </b>
            </div>
            <Progress
                aria-label={label}
                value={percent === undefined ? 0 : Math.min(100, percent)}
                tone={percent === undefined ? "neutral" : usageTone(percent, thresholds)}
            />
        </div>
    );
}

/**
 * "4 Servers · survives losing 1 Server" while it is connected; otherwise only what it holds, since the card's end
 * already says its state.
 */
function computeHealthSummary(compute: OverviewCompute) {
    const { tone } = describeStatus("compute", compute.status);
    const servers = compute.serverCount;
    const apps = `${compute.appCount} ${compute.appCount === 1 ? "App" : "Apps"}`;
    if (servers === undefined) return apps;
    const serverWord = `${servers} ${servers === 1 ? "Server" : "Servers"}`;
    return [serverWord, (tone === "success" && compute.resilience) || apps].join(" · ");
}

/** "0.4%", or "<0.1%" for an App that is idle but running. */
function formatCpu(percent: number) {
    return percent > 0 && percent < 0.1 ? "<0.1%" : `${percent.toFixed(1)}%`;
}

/** "389 MB", "1.2 GB": whole megabytes, one decimal from a gigabyte. */
function formatMemory(bytes: number) {
    return SizeConverter.convertBytesToReadableSize(bytes, bytes >= 1024 ** 3 ? 1 : 0);
}

/**
 * What a busy App is doing, live: running, the Loader while it deploys, or what went wrong. An App still serving
 * while its last deploy failed is running.
 */
function BusyState({ state, status }: { state: AppState; status?: DeploymentStatus }) {
    const shown = state === "running" ? "DEPLOYED" : status;
    const label = shown ? describeStatus("app", shown).label : "Checking…";
    if (state === "busy")
        return (
            <span className="st warn-text">
                <Loader />
                {label}
            </span>
        );
    const dot = { running: "ok", failed: "danger", stopped: "off", unknown: "off", checking: "off" }[state];
    return (
        <span className={cn("st", state === "failed" && "danger-text")}>
            <span className={cn("dot", dot)} />
            {label}
        </span>
    );
}

export function BusiestAppsSection({
    apps,
    stateOf,
    statusOf,
}: {
    apps: OverviewAppUsage[];
    stateOf: (appId: string) => AppState;
    statusOf: (appId: string) => DeploymentStatus | undefined;
}) {
    return (
        <section className="section" aria-labelledby="overview-busiest">
            <SectionHead
                id="overview-busiest"
                title="Busiest Apps"
                fact={<span className="count">CPU · Memory</span>}
                all={{ href: "/monitoring", label: "All in Monitoring" }}
            />
            <div className="list-group">
                {apps.slice(0, SUMMARY_ROWS).map((app) => (
                    <div key={app.appId} className="busy-row">
                        <span className="who">
                            <span className="truncate">
                                <Link href={appPath(app)} className={LIST_ROW_LINK}>
                                    {app.appName}
                                </Link>{" "}
                                <span className="text-tertiary">· {app.projectName}</span>
                            </span>
                            <BusyState state={stateOf(app.appId)} status={statusOf(app.appId)} />
                        </span>
                        <span className="num" title="CPU">
                            {formatCpu(app.cpuUsagePercent)}
                        </span>
                        <span className="num mem" title="Memory">
                            {formatMemory(app.ramUsageBytes)}
                        </span>
                    </div>
                ))}
            </div>
        </section>
    );
}
