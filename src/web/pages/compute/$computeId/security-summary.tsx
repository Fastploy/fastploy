import { IconAlertTriangleFilled, IconRefresh, IconShieldCheckFilled, IconShieldFilled } from "@tabler/icons-react";
import type { ReactNode } from "react";
import { securityContracts } from "@/shared/contracts/app/security";
import { formatNumber } from "@/shared/format/number";
import type { ComputeLockdownView, Lockdown } from "@/shared/model/compute-lockdown.model";
import type { ComputeSecurityView } from "@/shared/model/server-security.model";
import EmptyState from "@/web/components/custom/empty-state";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { scrollToSection } from "@/web/components/custom/settings-sections.utils";
import { StatusWord } from "@/web/components/custom/status-word";
import { Button } from "@/web/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useApiQuery } from "@/web/lib/api/use-api";
import { Actions } from "@/web/lib/utils/actions.utils";
import { cn } from "@/web/lib/utils/utils";
import { stateBadges } from "./security-labels";
import { openFromInternet, openPorts, scanReach, securityGaps, sshStat, summaryLine } from "./security-overview.utils";
import { useComputeSecurity, useSecurityChange } from "./security-queries";

const PORTS_SHOWN = 4;

const tones = { AT_RISK: "danger", NEEDS_ATTENTION: "warn", PROTECTED: "ok" } as const;

const lockdownStats: Record<Lockdown, { value: string; context: string }> = {
    STANDARD: { value: "Standard", context: "Recommended" },
    STRICT: { value: "Strict", context: "SSH off" },
    OFF: { value: "Off", context: "Servers keep their own settings" },
};

export default function SecuritySummary({
    computeId,
    view,
    lockdown,
}: {
    computeId: string;
    view: ComputeSecurityView;
    lockdown: ComputeLockdownView;
}) {
    const checking = view.servers.some((server) => server.checking);
    // While a check is out, the Security reads come again every few seconds, so results appear as they arrive.
    useComputeSecurity(computeId, (data) => data.security.servers.some((server) => server.checking));

    if (view.servers.length === 0) {
        return <EmptyState size="sm" title="No Servers yet" description="Security shows once a Server joins." />;
    }
    const tone = view.state ? tones[view.state] : undefined;
    return (
        <>
            <div className="cp-sum-head">
                <span className={cn("cp-sum-glyph", tone)} aria-hidden="true">
                    {tone === "ok" ? (
                        <IconShieldCheckFilled />
                    ) : tone ? (
                        <IconAlertTriangleFilled />
                    ) : (
                        <IconShieldFilled />
                    )}
                </span>
                <div className="min-w-0 flex-1">
                    <h2 className="cp-sum-line">{summaryLine(view, view.servers)}</h2>
                    <SummaryMeta view={view} checking={checking} />
                </div>
                <CheckNow computeId={computeId} checking={checking} />
            </div>
            <SummaryStats computeId={computeId} view={view} lockdown={lockdown} />
            <SecurityFacts view={view} />
        </>
    );
}

function SummaryMeta({ view, checking }: { view: ComputeSecurityView; checking: boolean }) {
    const state = view.state ? stateBadges[view.state] : undefined;
    const lastReport = view.servers
        .map((server) => server.receivedAt)
        .filter((value): value is string => value !== null)
        .sort()
        .at(-1);
    return (
        <div className="cp-sum-meta">
            <StatusWord tone={view.state ? tones[view.state] : "off"}>
                {state?.label ?? "Waiting for reports"}
            </StatusWord>
            <span className="sep-dot" />
            <Tooltip>
                <TooltipTrigger asChild>
                    <button type="button" className="cp-term">
                        Score {view.score ?? "—"}
                    </button>
                </TooltipTrigger>
                <TooltipContent className="block max-w-64 font-normal">
                    Out of 100. The Compute shows its weakest Server.
                </TooltipContent>
            </Tooltip>
            {(checking || lastReport) && <span className="sep-dot" />}
            <span>
                {checking ? (
                    "Checking…"
                ) : lastReport ? (
                    <>
                        Checked <RelativeTime at={lastReport} />
                    </>
                ) : null}
            </span>
        </div>
    );
}

function CheckNow({ computeId, checking }: { computeId: string; checking: boolean }) {
    const check = useSecurityChange(securityContracts.requestSecurityCheck);
    return (
        <Button
            variant="ghost"
            size="sm"
            aria-label="Check now"
            disabled={check.pending || checking}
            onClick={Actions.handler(() => check.run({ params: { computeId } }, "Security check started"))}
        >
            <IconRefresh />
            <span className="cp-hide-sm">Check now</span>
        </Button>
    );
}

function SummaryStats({
    computeId,
    view,
    lockdown,
}: {
    computeId: string;
    view: ComputeSecurityView;
    lockdown: ComputeLockdownView;
}) {
    const blocking = useApiQuery(securityContracts.getTrafficBlocking, { params: { computeId } }).data;
    const ports = openPorts(view.servers);
    const reach = scanReach(view.servers);
    const ssh = sshStat(view.servers);
    const blocked = blocking
        ? blocking.activity.countries.reduce((sum, { packets }) => sum + packets, blocking.activity.addressPackets)
        : undefined;
    return (
        <div className="stats cp-sec-stats">
            <Stat section="lockdown" label="Lockdown" {...lockdownStats[lockdown.lockdown]} />
            <Stat
                section="firewall"
                label="Firewall"
                value={ports === null ? "Not scanned" : `${ports.length} open ${ports.length === 1 ? "port" : "ports"}`}
                context={
                    ports === null
                        ? "Waiting for the outside scan"
                        : (reach ??
                          (ports.length === 0
                              ? "Nothing answers from outside"
                              : `${ports.slice(0, PORTS_SHOWN).join(", ")}${ports.length > PORTS_SHOWN ? ` +${ports.length - PORTS_SHOWN}` : ""}`))
                }
            />
            <Stat
                section="blocking"
                label="Blocked"
                value={blocked === undefined ? "—" : formatNumber(blocked)}
                context={blocking ? `in ${blocking.activity.days} days` : " "}
            />
            <Stat section="access" label="SSH" value={ssh.value} context={ssh.context} />
        </div>
    );
}

function Stat({
    section,
    label,
    value,
    context,
}: {
    section: string;
    label: string;
    value: ReactNode;
    context: ReactNode;
}) {
    return (
        <a
            href={`#security-${section}`}
            className="stat"
            onClick={(event) => {
                event.preventDefault();
                scrollToSection(document.getElementById(`security-${section}`));
            }}
        >
            <span className="stat-label">{label}</span>
            <span className="stat-value">{value}</span>
            <span className="stat-ctx">{context}</span>
        </a>
    );
}

/** Where the Servers disagree on what is open, and what the summary cannot vouch for yet. */
function SecurityFacts({ view }: { view: ComputeSecurityView }) {
    const open = openFromInternet(view.servers);
    const differ = open.length > 1 ? open : [];
    const gaps = securityGaps(view.servers);
    if (differ.length === 0 && gaps.length === 0) return null;
    return (
        <dl className="cp-quiet-lines">
            {differ.map(({ ports, servers }) => (
                <div key={ports}>
                    <dt>Open from the internet</dt>
                    <dd>
                        <span className="mono">{ports}</span> on {servers}
                    </dd>
                </div>
            ))}
            {gaps.map(({ label, servers }) => (
                <div key={label}>
                    <dt>{label}</dt>
                    <dd>{servers}</dd>
                </div>
            ))}
        </dl>
    );
}
