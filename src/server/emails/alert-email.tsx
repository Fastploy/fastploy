import { EmailButton, EmailCode, EmailFacts, EmailLayout, EmailLink, EmailText } from "./email-layout";

type AlertEmailProps = {
    title: string;
    lines: string[];
    technical?: string;
    facts: [string, string][];
    url?: string;
    settingsUrl?: string;
    organizationName: string;
};

/** Carries names, times and the Alert's own detail, never variable values or credentials. */
export function AlertEmail({ title, lines, technical, facts, url, settingsUrl, organizationName }: AlertEmailProps) {
    return (
        <EmailLayout
            preview={lines[0] ?? title}
            heading={title}
            footer={
                <>
                    You receive this email as an owner or admin of {organizationName}. Turn Alert emails off in Settings
                    &gt; Notifications.
                    {settingsUrl && (
                        <>
                            {" "}
                            <EmailLink href={settingsUrl}>Notification settings</EmailLink>
                        </>
                    )}
                </>
            }
        >
            {lines.map((line) => (
                <EmailText key={line}>{line}</EmailText>
            ))}
            {technical && (
                <>
                    <EmailText>Technical details</EmailText>
                    <EmailCode>{technical}</EmailCode>
                </>
            )}
            <EmailFacts facts={facts} />
            {url && <EmailButton href={url}>Open in Fastploy</EmailButton>}
        </EmailLayout>
    );
}

AlertEmail.PreviewProps = {
    title: "Server offline: server-1 (Production)",
    lines: [
        "Fastploy has not heard from this Server since 25 Sep 2026, 11:50 UTC. Apps on other Servers keep running.",
    ],
    technical: "last heartbeat: 25 Sep 2026, 11:50 UTC",
    facts: [
        ["Compute", "Production"],
        ["Organization", "Northwind"],
        ["Opened", "25 Sep 2026, 11:55 UTC"],
    ],
    url: "https://fastploy.example/compute/compute-1",
    settingsUrl: "https://fastploy.example/settings/notifications",
    organizationName: "Northwind",
} satisfies AlertEmailProps;
