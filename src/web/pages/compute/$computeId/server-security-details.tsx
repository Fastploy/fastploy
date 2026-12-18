import { IconShieldCheckFilled } from "@tabler/icons-react";
import type { ReactNode } from "react";
import type { ServerSecuritySummary, ServerSecurityView } from "@/shared/model/server-security.model";
import type { SecurityFinding, SecuritySeverity } from "@/shared/utils/server-security-findings.utils";
import { CopyButton } from "@/web/components/custom/copy-button";
import { MoreRows } from "@/web/components/custom/list-limit";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { ServerName } from "@/web/components/custom/server-name";
import { cn } from "@/web/lib/utils/utils";
import { installBadges } from "../server-install-steps";
import { UnfinishedInstall } from "../unfinished-install";
import { severityBadges, stateBadges } from "./security-labels";
import { remedyCommand } from "./security-overview.utils";

const severityOrder: SecuritySeverity[] = ["critical", "high", "medium", "low"];
const FINDINGS_SHOWN = 4;

/** Every Server's findings in one list, worst first, then what each Server's details say. */
export function SecurityFindings({ servers }: { servers: ServerSecurityView[] }) {
    if (servers.length === 0) return null;
    const findings = servers
        .flatMap((server) => server.findings.map((finding) => ({ server: server.name, finding })))
        .sort((a, b) => severityOrder.indexOf(a.finding.severity) - severityOrder.indexOf(b.finding.severity));
    const waiting = servers.filter((server) => server.install || server.status !== "REPORTED" || !server.summary);
    const detailed = servers.filter((server) => !server.install && server.status === "REPORTED" && server.summary);
    return (
        <>
            {findings.length === 0 && waiting.length === 0 ? (
                <div className="empty">
                    <IconShieldCheckFilled className="art text-ok-text" aria-hidden="true" />
                    <h3>Nothing to fix</h3>
                    <p>Each Server checks itself again on its next report, and Fastploy scans it from outside.</p>
                </div>
            ) : (
                <div className="list-group">
                    {waiting.map((server) => (
                        <ServerWaiting key={server.nodeId} server={server} />
                    ))}
                    <MoreRows
                        limit={FINDINGS_SHOWN}
                        noun="findings"
                        rows={findings.map(({ server, finding }) => (
                            <FindingRow key={`${server}-${finding.id}`} server={server} finding={finding} />
                        ))}
                    />
                </div>
            )}
            {detailed.length > 0 && (
                <details className="cp-sec-more">
                    <summary>System details</summary>
                    <div className="cp-sec-facts">
                        {detailed.map((server) => (
                            <section key={server.nodeId} aria-label={server.name}>
                                <ServerSecurityHeading server={server} />
                                {server.summary && (
                                    <ServerFacts summary={server.summary} scanned={server.scannedAt !== null} />
                                )}
                            </section>
                        ))}
                    </div>
                </details>
            )}
        </>
    );
}

/** A Server's name, state and score, and when Fastploy last heard from it and scanned it. */
function ServerSecurityHeading({ server }: { server: ServerSecurityView }) {
    const state = stateBadges[server.state];
    return (
        <p className="cp-facts-head">
            <span className="mono">{server.name}</span>
            <span className="sep-dot" />
            {state.label}, {server.score} of 100
            <span className="sep-dot" />
            Reported {server.receivedAt ? <RelativeTime at={server.receivedAt} /> : "never"} · Scanned{" "}
            {server.scannedAt ? <RelativeTime at={server.scannedAt} /> : "not yet"}
        </p>
    );
}

/** A Server that cannot say yet whether it is protected: its install, its Fastploy OS or its first report. */
function ServerWaiting({ server }: { server: ServerSecurityView }) {
    const title = server.install
        ? installBadges[server.install.state].label
        : server.status === "UPDATE_AGENT"
          ? "Waiting for Fastploy OS update"
          : "Waiting for the first report";
    return (
        <div className="cp-finding">
            <span className="cp-sev">—</span>
            <div className="cp-f-text">
                <span className="cp-f-t">{title}</span>
                <span className="cp-f-d">
                    {server.install
                        ? "Fastploy can't tell whether this Server is protected until its install finishes."
                        : server.status === "UPDATE_AGENT"
                          ? "Security reports arrive with the next Fastploy OS update."
                          : "The Server's first security report has not arrived."}
                </span>
                {server.install && <UnfinishedInstall install={server.install} />}
            </div>
            <ServerName name={server.name} className="cp-f-srv mono" />
        </div>
    );
}

function FindingRow({ server, finding }: { server: string; finding: SecurityFinding }) {
    const run = remedyCommand(finding.remedy);
    return (
        <div className="cp-finding">
            <span className={cn("cp-sev", finding.severity)}>{severityBadges[finding.severity].label}</span>
            <div className="cp-f-text">
                <span className="cp-f-t">{finding.title}</span>
                <span className="cp-f-d">{finding.detail}</span>
                {run ? (
                    <span className="cp-f-run">
                        <span className="cp-f-r">
                            {run.lead} on <span className="mono">{server}</span>:
                        </span>
                        <span className="copy-field cp-f-cmd">
                            <span>{run.command}</span>
                            <CopyButton value={run.command} label="command" />
                        </span>
                    </span>
                ) : (
                    <span className="cp-f-r">
                        <WithCode text={finding.remedy} />
                    </span>
                )}
            </div>
            <ServerName name={server} className="cp-f-srv mono" />
        </div>
    );
}

/** A remedy marks commands with backticks; they show as code. */
function WithCode({ text }: { text: string }) {
    let offset = 0;
    return text.split("`").map((part, index) => {
        const start = offset;
        offset += part.length + 1;
        if (index % 2 === 0) return part;
        return (
            <code key={start} className="mono">
                {part}
            </code>
        );
    });
}

function ServerFacts({ summary, scanned }: { summary: ServerSecuritySummary; scanned: boolean }) {
    const updates =
        summary.securityUpdates + summary.otherUpdates === 0
            ? "Up to date"
            : `${summary.securityUpdates} security, ${summary.otherUpdates} other`;
    return (
        <dl className="grid gap-x-8 gap-y-3 text-copy-13 md:grid-cols-2">
            <Fact label="System">{summary.os}</Fact>
            <Fact label="Kernel" mono>
                {summary.kernel}
            </Fact>
            <Fact label="Running for">{formatUptime(summary.uptimeSeconds)}</Fact>
            <Fact label="Updates">{updates}</Fact>
            <Fact label="Automatic security updates">{summary.automaticUpdates ? "On" : "Off"}</Fact>
            <Fact label="Restart">{summary.restartRequired ? "Needed" : "Not needed"}</Fact>
            <Fact label="SSH">
                {!summary.sshActive ? "Off" : summary.sshPasswordLogin ? "Keys and passwords" : "Keys only"}
            </Fact>
            <Fact label="Firewall">{summary.firewall ? "On" : "Off"}</Fact>
            <Fact label="Open to the internet">
                {scanned ? <OpenPorts ports={summary.openTcpPorts} /> : "Not scanned yet"}
            </Fact>
            <Fact label="Listening on every address" mono>
                {summary.publicListeners
                    .map(({ protocol, port, processes }) =>
                        processes.length > 0 ? `${port}/${protocol} ${processes.join(", ")}` : `${port}/${protocol}`,
                    )
                    .join(" · ") || "Nothing"}
            </Fact>
        </dl>
    );
}

const UNEXPLAINED = "Nothing in Fastploy opened it";

/** Open ports grouped by what opened them, such as a public database, so the unexplained ones stand out. */
function OpenPorts({ ports }: { ports: ServerSecuritySummary["openTcpPorts"] }) {
    if (ports.length === 0) return "No TCP port";
    const groups = new Map<string, number[]>();
    for (const { port, purpose } of ports)
        groups.set(purpose ?? UNEXPLAINED, [...(groups.get(purpose ?? UNEXPLAINED) ?? []), port]);
    return (
        <ul className="space-y-1">
            {[...groups].map(([purpose, numbers]) => (
                <li key={purpose} className="grid grid-cols-[minmax(3rem,auto)_1fr] gap-x-3">
                    <span className="font-mono tabular-nums">{numbers.join(", ")}</span>
                    <span className={purpose === UNEXPLAINED ? "text-warning" : "text-muted-foreground"}>
                        {purpose}
                    </span>
                </li>
            ))}
        </ul>
    );
}

function Fact({ label, mono, children }: { label: string; mono?: boolean; children: ReactNode }) {
    return (
        <div className="min-w-0 space-y-1">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className={mono ? "break-words font-mono" : "break-words"}>{children}</dd>
        </div>
    );
}

function formatUptime(seconds: number) {
    const days = Math.floor(seconds / 86_400);
    if (days > 0) return `${days} ${days === 1 ? "day" : "days"}`;
    const hours = Math.floor(seconds / 3_600);
    if (hours > 0) return `${hours} ${hours === 1 ? "hour" : "hours"}`;
    const minutes = Math.max(1, Math.floor(seconds / 60));
    return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}
