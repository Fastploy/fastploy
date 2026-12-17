import {
    IconAlertTriangleFilled,
    IconFlameFilled,
    IconGaugeFilled,
    IconHistory,
    IconLockFilled,
    IconMapFilled,
    IconTerminal2Filled,
} from "@tabler/icons-react";
import FirewallRules from "./firewall-rules";
import LockdownSettings from "./lockdown-settings";
import SecurityActivity from "./security-activity";
import { SecurityLayout, type SecurityNavItem, SecuritySection } from "./security-layout";
import { Loaded, useComputeSecurity } from "./security-queries";
import SecuritySummary from "./security-summary";
import { ServerSignIns, SshKeys } from "./server-access";
import { SecurityFindings } from "./server-security-details";
import TerminalSessions from "./terminal-sessions";
import TrafficBlocking from "./traffic-blocking";

/** The Security tab: the summary, the findings, lockdown, firewall, blocking, Server access and the activity. */
export function ComputeSecurityTab({ computeId }: { computeId: string }) {
    const query = useComputeSecurity(computeId);
    return (
        <Loaded query={query}>
            {({ security, lockdown, terminal, access }) => {
                const findings = security.servers.reduce((sum, server) => sum + server.findings.length, 0);
                const rules = lockdown.rules.filter((rule) => !rule.locked).length;
                const nav: SecurityNavItem[] = [
                    { id: "summary", title: "Summary", icon: <IconGaugeFilled /> },
                    {
                        id: "findings",
                        title: "Findings",
                        icon: <IconAlertTriangleFilled />,
                        meta: findings || undefined,
                        danger: security.counts.critical > 0,
                    },
                    { id: "lockdown", title: "Lockdown", icon: <IconLockFilled /> },
                    { id: "firewall", title: "Firewall", icon: <IconFlameFilled />, meta: rules || undefined },
                    { id: "blocking", title: "Blocking", icon: <IconMapFilled /> },
                    { id: "access", title: "Server access", icon: <IconTerminal2Filled /> },
                    { id: "activity", title: "Activity", icon: <IconHistory /> },
                ];
                return (
                    <SecurityLayout nav={nav}>
                        <SecuritySection id="summary">
                            <SecuritySummary computeId={computeId} view={security} lockdown={lockdown} />
                        </SecuritySection>
                        <SecuritySection
                            id="findings"
                            title="Findings"
                            count={findings || undefined}
                            help="Worst first. A Server starts at 100 and loses 30 per critical, 12 per high, 5 per medium and 1 per low finding. The Compute shows its weakest Server."
                        >
                            <SecurityFindings servers={security.servers} />
                        </SecuritySection>
                        <LockdownSettings computeId={computeId} view={lockdown} reported={security.servers} />
                        <FirewallRules computeId={computeId} view={lockdown} reported={security.servers} />
                        <TrafficBlocking computeId={computeId} />
                        <SecuritySection id="access" title="Server access">
                            <TerminalSessions computeId={computeId} view={terminal} />
                            <ServerSignIns view={access} />
                            <SshKeys computeId={computeId} view={access} />
                        </SecuritySection>
                        <SecuritySection id="activity" title="Activity" count="Who changed what">
                            <SecurityActivity computeId={computeId} />
                        </SecuritySection>
                    </SecurityLayout>
                );
            }}
        </Loaded>
    );
}
