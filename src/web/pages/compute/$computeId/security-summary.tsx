import { securityContracts } from "@/shared/contracts/app/security";
import { formatRelativeTime } from "@/shared/format/date";
import type { ComputeSecurityView } from "@/shared/model/server-security.model";
import type { SecuritySeverity } from "@/shared/utils/server-security-findings.utils";
import EmptyState from "@/web/components/custom/empty-state";
import { Kpi, KpiUnit } from "@/web/components/custom/kpi";
import { Button } from "@/web/components/ui/button";
import { Card, CardContent } from "@/web/components/ui/card";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { Actions } from "@/web/lib/utils/actions.utils";
import { severityBadges, stateBadges } from "./security-labels";
import { openFromInternet, securityGaps } from "./security-overview.utils";
import { useComputeSecurity, useSecurityChange } from "./security-queries";

const severities: SecuritySeverity[] = ["critical", "high", "medium", "low"];

export default function SecuritySummary({ computeId, view }: { computeId: string; view: ComputeSecurityView }) {
    const checking = view.servers.some((server) => server.checking);
    // While a check is out, the Security reads come again every few seconds, so results appear as they arrive.
    useComputeSecurity(computeId, (data) => data.security.servers.some((server) => server.checking));

    if (view.servers.length === 0) {
        return <EmptyState size="sm" title="No Servers yet" description="Security shows once a Server joins." />;
    }
    return (
        <Card>
            <CardContent className="space-y-6">
                <div className="flex flex-col gap-6 md:flex-row md:items-end md:justify-between">
                    <SecurityKpis view={view} />
                    <CheckNow computeId={computeId} view={view} checking={checking} />
                </div>
                <SecurityFacts view={view} />
            </CardContent>
        </Card>
    );
}

function SecurityKpis({ view }: { view: ComputeSecurityView }) {
    const state = view.state ? stateBadges[view.state] : undefined;
    const found = severities.filter((severity) => view.counts[severity] > 0);
    return (
        <div className="flex flex-wrap items-end gap-x-12 gap-y-4">
            <Kpi label="Servers">{view.servers.length}</Kpi>
            <Kpi label="Score">
                {view.score ?? "—"}
                <KpiUnit>of 100</KpiUnit>
            </Kpi>
            <div className="space-y-2">
                <div className="text-copy-13 text-muted-foreground">State</div>
                {state ? (
                    <StatusBadge tone={state.tone}>{state.label}</StatusBadge>
                ) : (
                    <StatusBadge>Waiting for reports</StatusBadge>
                )}
            </div>
            <div className="space-y-2">
                <div className="text-copy-13 text-muted-foreground">Findings</div>
                <div className="flex flex-wrap gap-2">
                    {found.length === 0 && <StatusBadge>None</StatusBadge>}
                    {found.map((severity) => (
                        <StatusBadge key={severity} tone={severityBadges[severity].tone}>
                            {view.counts[severity]} {severityBadges[severity].label.toLowerCase()}
                        </StatusBadge>
                    ))}
                </div>
            </div>
        </div>
    );
}

function CheckNow({ computeId, view, checking }: { computeId: string; view: ComputeSecurityView; checking: boolean }) {
    const { formatDateTime } = useDateFormat();
    const check = useSecurityChange(securityContracts.requestSecurityCheck);
    const lastReport = view.servers
        .map((server) => server.receivedAt)
        .filter((value): value is string => value !== null)
        .sort()
        .at(-1);
    return (
        <div className="flex items-center gap-3">
            <span className="text-copy-13 text-muted-foreground" title={formatDateTime(lastReport)}>
                {checking ? "Checking…" : lastReport ? `Checked ${formatRelativeTime(lastReport)}` : ""}
            </span>
            <Button
                variant="outline"
                size="sm"
                disabled={check.pending || checking}
                onClick={Actions.handler(() => check.run({ params: { computeId } }, "Security check started"))}
            >
                Check now
            </Button>
        </div>
    );
}

/** What the outside scans reached, and what the summary cannot vouch for yet. */
function SecurityFacts({ view }: { view: ComputeSecurityView }) {
    const open = openFromInternet(view.servers);
    const gaps = securityGaps(view.servers);
    if (open.length === 0 && gaps.length === 0) return null;
    return (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-6 gap-y-2 text-copy-13">
            {open.length > 0 && (
                <>
                    <dt className="text-muted-foreground">Open from the internet</dt>
                    <dd className="space-y-1">
                        {open.map(({ ports, servers }) => (
                            <p key={ports}>
                                <span className="font-mono tabular-nums text-foreground">{ports}</span>
                                {servers && <span className="text-muted-foreground"> on {servers}</span>}
                            </p>
                        ))}
                    </dd>
                </>
            )}
            {gaps.map(({ label, servers }) => (
                <div key={label} className="contents">
                    <dt className="text-muted-foreground">{label}</dt>
                    <dd className="text-foreground">{servers}</dd>
                </div>
            ))}
        </dl>
    );
}
