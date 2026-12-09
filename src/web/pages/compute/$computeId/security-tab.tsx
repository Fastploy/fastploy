import { IconAlertTriangle, IconHistory, IconKey, IconLock, IconLogin2, IconShieldCheck } from "@tabler/icons-react";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { SettingsSections } from "@/web/components/custom/settings-sections";
import FirewallRules from "./firewall-rules";
import LockdownSettings from "./lockdown-settings";
import SecurityActivity from "./security-activity";
import { Loaded, useComputeSecurity } from "./security-queries";
import SecuritySummary from "./security-summary";
import { ServerSignIns, SshKeys } from "./server-access";
import { ServerFindings } from "./server-security-details";
import TerminalSessions from "./terminal-sessions";
import { trafficBlockingSections } from "./traffic-blocking";

/** The Security tab: the summary, each Server's findings, lockdown, firewall, Server access, Security activity and blocking. */
export function ComputeSecurityTab({ computeId }: { computeId: string }) {
    const query = useComputeSecurity(computeId);
    return (
        <Loaded query={query}>
            {({ security, lockdown, terminal, access }) => (
                <SettingsSections
                    filterable={false}
                    sections={[
                        {
                            id: "security-summary",
                            mergeHeading: true,
                            title: "Summary",
                            icon: <IconShieldCheck />,
                            content: <SecuritySummary computeId={computeId} view={security} />,
                        },
                        {
                            id: "findings",
                            title: "Findings",
                            description: "What each Server reported, worst first.",
                            icon: <IconAlertTriangle />,
                            content: <ServerFindings servers={security.servers} />,
                        },
                        {
                            id: "lockdown",
                            title: "Lockdown",
                            description: "Hardening for every Server's operating system.",
                            icon: <IconLock />,
                            content: (
                                <LockdownSettings computeId={computeId} view={lockdown} reported={security.servers} />
                            ),
                        },
                        {
                            id: "firewall",
                            title: "Firewall",
                            description:
                                "Closed to the internet unless listed; the private network and Tailscale reach every port.",
                            icon: <ProductIcon.firewall />,
                            content: (
                                <FirewallRules computeId={computeId} view={lockdown} reported={security.servers} />
                            ),
                        },
                        {
                            id: "server-terminal",
                            title: "Server terminal",
                            description: "Recorded root shell, opened with a reason and a 2FA code.",
                            icon: <ProductIcon.terminal />,
                            content: <TerminalSessions computeId={computeId} view={terminal} />,
                        },
                        {
                            id: "sign-ins",
                            title: "Sign-ins",
                            description:
                                "Who signed in to each Server in the last 30 days, other than the Server terminal.",
                            icon: <IconLogin2 />,
                            content: <ServerSignIns view={access} />,
                        },
                        {
                            id: "ssh-keys",
                            title: "SSH keys",
                            description: "The keys each account on the Servers accepts.",
                            icon: <IconKey />,
                            content: <SshKeys computeId={computeId} view={access} />,
                        },
                        {
                            id: "security-activity",
                            title: "Activity",
                            description: "Security changes and sign-ins, newest first, kept for a year.",
                            icon: <IconHistory />,
                            content: <SecurityActivity computeId={computeId} />,
                        },
                        ...trafficBlockingSections(computeId),
                    ]}
                />
            )}
        </Loaded>
    );
}
