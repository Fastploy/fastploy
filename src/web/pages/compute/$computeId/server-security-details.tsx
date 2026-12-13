import type { ReactNode } from "react";
import type { ServerSecuritySummary, ServerSecurityView } from "@/shared/model/server-security.model";
import type { SecurityFinding } from "@/shared/utils/server-security-findings.utils";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { Card, CardContent } from "@/web/components/ui/card";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { installBadges } from "../server-install-steps";
import { UnfinishedInstall } from "../unfinished-install";
import { severityBadges, stateBadges } from "./security-labels";

/** Every Server's findings in one list, grouped by Server. */
export function ServerFindings({ servers }: { servers: ServerSecurityView[] }) {
    if (servers.length === 0) return null;
    return (
        <Card>
            <CardContent className="space-y-6">
                {servers.map((server) => (
                    <section key={server.nodeId} aria-label={server.name} className="space-y-3">
                        <ServerSecurityHeading server={server} />
                        <ServerSecurityDetails server={server} />
                    </section>
                ))}
            </CardContent>
        </Card>
    );
}

/** A Server's name, its state and score, and when Fastploy last heard from it and scanned it. */
function ServerSecurityHeading({ server }: { server: ServerSecurityView }) {
    const state = server.status === "REPORTED" ? stateBadges[server.state] : undefined;
    const install = server.install ? installBadges[server.install.state] : undefined;
    return (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="font-mono text-label-14 text-foreground">{server.name}</span>
            {install && <StatusBadge tone={install.tone}>{install.label}</StatusBadge>}
            {state && <StatusBadge tone={state.tone}>{state.label}</StatusBadge>}
            {state && <span className="text-copy-13 text-muted-foreground tabular-nums">{server.score} of 100</span>}
            {server.status === "REPORTED" && (
                <span className="ml-auto text-copy-13 text-muted-foreground">
                    Reported {server.receivedAt ? <RelativeTime at={server.receivedAt} /> : "never"} · Scanned{" "}
                    {server.scannedAt ? <RelativeTime at={server.scannedAt} /> : "not yet"}
                </span>
            )}
        </div>
    );
}

export default function ServerSecurityDetails({ server }: { server: ServerSecurityView }) {
    if (server.install) {
        return (
            <div className="space-y-3">
                <p className="text-copy-13 text-foreground">
                    Fastploy can&apos;t tell whether this Server is protected until its install finishes.
                </p>
                <UnfinishedInstall install={server.install} />
                {server.findings.length > 0 && <Findings findings={server.findings} />}
            </div>
        );
    }
    if (server.status === "UPDATE_AGENT") {
        return (
            <div className="flex flex-wrap items-center gap-2 text-copy-13 text-muted-foreground">
                <StatusBadge>Waiting for Fastploy OS update</StatusBadge>
                Security reports arrive with the next Fastploy OS update.
            </div>
        );
    }
    if (server.status === "WAITING" || !server.summary) {
        return (
            <div className="space-y-3">
                <p className="text-copy-13 text-muted-foreground">Waiting for the first report</p>
                {server.findings.length > 0 && <Findings findings={server.findings} />}
            </div>
        );
    }
    return (
        <div className="space-y-3">
            <Findings findings={server.findings} />
            <details className="group">
                <summary className="cursor-pointer text-copy-13 text-muted-foreground hover:text-foreground">
                    System details
                </summary>
                <div className="pt-3">
                    <ServerFacts summary={server.summary} scanned={server.scannedAt !== null} />
                </div>
            </details>
        </div>
    );
}

function Findings({ findings }: { findings: SecurityFinding[] }) {
    if (findings.length === 0) return <p className="text-copy-13 text-success">Nothing to fix</p>;
    return (
        <ListRowGroup>
            {findings.map((finding) => (
                <ListRow key={finding.id} density="comfortable" className="items-start">
                    <StatusBadge tone={severityBadges[finding.severity].tone} className="mt-1 w-16 justify-center">
                        {severityBadges[finding.severity].label}
                    </StatusBadge>
                    <div className="min-w-0 space-y-1">
                        <p className="text-label-14 text-foreground">{finding.title}</p>
                        <p className="text-copy-13 text-muted-foreground">{finding.detail}</p>
                        <p className="text-copy-13 text-foreground">
                            <WithCode text={finding.remedy} />
                        </p>
                    </div>
                </ListRow>
            ))}
        </ListRowGroup>
    );
}

/** A remedy marks commands with backticks; they show as code chips. */
function WithCode({ text }: { text: string }) {
    let offset = 0;
    return text.split("`").map((part, index) => {
        const start = offset;
        offset += part.length + 1;
        if (index % 2 === 0) return part;
        return (
            <code
                key={start}
                className="rounded-chip bg-surface-active px-1 py-1 font-mono text-label-12 text-foreground"
            >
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
