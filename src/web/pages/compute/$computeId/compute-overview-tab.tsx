import { IconAlertTriangleFilled, IconCircleDashed, IconShieldCheck, IconShieldX } from "@tabler/icons-react";
import type { ReactNode } from "react";
import type { OutputOf } from "@/shared/api/client";
import { computeContracts } from "@/shared/contracts/app/compute";
import type { ComputeServerModel } from "@/shared/model/compute-management.model";
import { computeResilience } from "@/shared/utils/compute-resilience.utils";
import { DISK_USAGE_THRESHOLDS, diskUsage } from "@/shared/utils/disk-usage.utils";
import { formatWindowStart } from "@/shared/utils/restart-window.utils";
import EmptyState from "@/web/components/custom/empty-state";
import { PageSection } from "@/web/components/custom/page-header";
import { Link } from "@/web/components/ui/link";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { useApiQuery } from "@/web/lib/api/use-api";
import { cn } from "@/web/lib/utils/utils";
import ComputeServers from "./compute-servers";
import { stateBadges } from "./security-labels";
import { openFromInternet, sshSummary } from "./security-overview.utils";
import { useComputeSecurity } from "./security-queries";

type ComputePage = OutputOf<typeof computeContracts.getCompute>;

const RESILIENCE_ICON = {
    success: <IconShieldCheck className="mt-1 size-5 shrink-0 text-success" aria-hidden="true" />,
    warning: <IconAlertTriangleFilled className="mt-1 size-5 shrink-0 text-warning" aria-hidden="true" />,
    danger: <IconShieldX className="mt-1 size-5 shrink-0 text-danger" aria-hidden="true" />,
    neutral: <IconCircleDashed className="mt-1 size-5 shrink-0 text-muted-foreground" aria-hidden="true" />,
};

/** High availability in words, from the Servers that answer, with what a loss would do. */
function Availability({ servers }: { servers: ComputeServerModel[] }) {
    const resilience = computeResilience(servers);
    return (
        <section aria-label="High availability" className="flex gap-4 rounded-lg border p-4">
            {RESILIENCE_ICON[resilience.tone]}
            <div className="min-w-0 space-y-1">
                <p className="text-heading-16">{resilience.title}</p>
                <p className="text-copy-13 text-muted-foreground">{resilience.detail}</p>
            </div>
        </section>
    );
}

function Fact({ label, value, line }: { label: string; value: ReactNode; line?: ReactNode }) {
    return (
        <div className="min-w-0 space-y-1">
            <p className="text-copy-13 text-muted-foreground">{label}</p>
            <p className="text-heading-16 tabular-nums">{value}</p>
            {line && <p className="text-copy-13 text-muted-foreground">{line}</p>}
        </div>
    );
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** "15 GB", from the megabytes a Volume asks for. */
function megabytes(mb: number) {
    return mb >= 1024 ? `${Number((mb / 1024).toFixed(1))} GB` : `${mb} MB`;
}

/** "41–63% used", or one figure when every Server's disk is as full. */
function diskRange(servers: ComputeServerModel[]) {
    const percents = servers
        .map(({ resources }) => (resources ? diskUsage(resources) : undefined))
        .filter((disk) => disk !== undefined && disk.capacity > 0)
        .map((disk) => Math.round(disk?.usedPercent ?? 0));
    if (percents.length === 0) return undefined;
    const low = Math.min(...percents);
    const high = Math.max(...percents);
    return low === high ? `${low}% used` : `${low}–${high}% used`;
}

/** The Volumes the Apps ask for, each Server's disk, and where web traffic arrives. */
function Storage({ page }: { page: ComputePage }) {
    const servers = page.servers ?? [];
    const disk = diskRange(servers);
    return (
        <PageSection title="Storage">
            <div className="grid gap-6 rounded-lg border p-4 md:grid-cols-3">
                <Fact
                    label="Volumes"
                    value={page.volumes.count === 0 ? "None yet" : `${megabytes(page.volumes.requestedMb)} requested`}
                    line={
                        page.volumes.count > 0 ? `${plural(page.volumes.count, "Volume")} of the Apps here` : undefined
                    }
                />
                <Fact
                    label="Disk"
                    value={disk ?? "—"}
                    line={
                        disk
                            ? `Across ${plural(servers.length, "Server")}; amber from ${DISK_USAGE_THRESHOLDS.warn}%, red from ${DISK_USAGE_THRESHOLDS.critical}%`
                            : "Shows once the Servers answer"
                    }
                />
                <Fact
                    label="Public addresses"
                    value={
                        page.publicAddresses.length === 0 ? (
                            "None yet"
                        ) : (
                            <span className="block space-y-1">
                                {page.publicAddresses.map((address) => (
                                    <span
                                        key={address}
                                        className="block truncate font-mono text-label-14"
                                        title={address}
                                    >
                                        {address}
                                    </span>
                                ))}
                            </span>
                        )
                    }
                    line="Apps receive web traffic on ports 80 and 443 here"
                />
            </div>
        </PageSection>
    );
}

/** A summary's line: a name on the left, what is true of it on the right, stacked on a phone. */
function SummaryLine({ title, children }: { title: string; children: ReactNode }) {
    return (
        <li className="flex flex-col items-start gap-1 px-4 py-3 md:flex-row md:items-center md:justify-between md:gap-4">
            <span className="shrink-0 text-copy-13">{title}</span>
            <span className="min-w-0 text-copy-13 text-muted-foreground md:truncate md:text-right">{children}</span>
        </li>
    );
}

function OpenLink({ computeId, tab, label }: { computeId: string; tab: string; label: string }) {
    return (
        <Link
            href={`/compute/${computeId}?tabName=${tab}`}
            aria-label={label}
            className="rounded-control text-label-13 text-muted-foreground hover:text-foreground focus-visible:focus-ring"
        >
            Open
        </Link>
    );
}

const RUN_WORDS = { RUNNING: "Running now", COMPLETED: "Finished", FAILED: "Failed" } as const;

/** The restart window and the latest run, with the way to the Updates tab. */
function UpdatesSummary({ computeId }: { computeId: string }) {
    const { data, error } = useApiQuery(computeContracts.getSystemUpdates, { params: { computeId } });
    const [latest] = data?.runs ?? [];
    return (
        <PageSection
            title="Updates"
            className="min-w-0"
            actions={<OpenLink computeId={computeId} tab="updates" label="Open Updates" />}
        >
            <ul className="divide-y rounded-lg border">
                {error ? (
                    <SummaryLine title="Updates">Can't load right now</SummaryLine>
                ) : (
                    <>
                        <SummaryLine title="Security updates">
                            {data
                                ? data.settings.automaticSecurityUpdates
                                    ? "Installed automatically"
                                    : "Installed by hand"
                                : "…"}
                        </SummaryLine>
                        <SummaryLine title="Restart window">
                            {data?.nextWindow
                                ? formatWindowStart(new Date(data.nextWindow), data.settings.timeZone)
                                : "None planned"}
                        </SummaryLine>
                        <SummaryLine title="Latest run">
                            <span className={cn(latest?.state === "FAILED" && "text-danger")}>
                                {latest ? RUN_WORDS[latest.state] : "None yet"}
                            </span>
                        </SummaryLine>
                    </>
                )}
            </ul>
        </PageSection>
    );
}

/** The security state, what is open to the internet and how the Servers are reached, each said once. */
function SecuritySummary({ computeId }: { computeId: string }) {
    const { data, error } = useComputeSecurity(computeId);
    const security = data?.security;
    const findings = security ? Object.values(security.counts).reduce((sum, count) => sum + count, 0) : undefined;
    const state = security?.state ? stateBadges[security.state] : undefined;
    const open = security ? openFromInternet(security.servers) : [];
    return (
        <PageSection
            title="Security"
            className="min-w-0"
            fact={findings === undefined ? undefined : findings === 0 ? "No findings" : plural(findings, "finding")}
            actions={<OpenLink computeId={computeId} tab="security" label="Open Security" />}
        >
            <ul className="divide-y rounded-lg border">
                {error ? (
                    <SummaryLine title="Security">Can't load right now</SummaryLine>
                ) : (
                    <>
                        <SummaryLine title="State">
                            {state ? <StatusBadge tone={state.tone}>{state.label}</StatusBadge> : "Waiting for reports"}
                        </SummaryLine>
                        <SummaryLine title="Open to the internet">
                            {open.length === 0
                                ? "Not reported yet"
                                : open
                                      .map(({ ports, servers }) => (servers ? `${ports} on ${servers}` : ports))
                                      .join(" · ")}
                        </SummaryLine>
                        <SummaryLine title="Server access">
                            {(security && sshSummary(security.servers)) ?? "Not reported yet"}
                        </SummaryLine>
                    </>
                )}
            </ul>
        </PageSection>
    );
}

/** The Compute's Overview tab: its availability, Servers, storage, and summaries of Updates and Security. */
export default function ComputeOverviewTab({ page }: { page: ComputePage }) {
    const computeId = page.compute.id;
    return (
        <div className="flex flex-col gap-section-gap">
            {page.servers ? (
                <>
                    <Availability servers={page.servers} />
                    <ComputeServers computeId={computeId} servers={page.servers} lifecycleNodes={page.lifecycleNodes} />
                </>
            ) : (
                <EmptyState
                    size="sm"
                    title="Can't load Servers"
                    description="Fastploy can't reach this Compute. Refresh to try again."
                />
            )}
            <Storage page={page} />
            <div className="grid gap-section-gap lg:grid-cols-2">
                <UpdatesSummary computeId={computeId} />
                <SecuritySummary computeId={computeId} />
            </div>
        </div>
    );
}
