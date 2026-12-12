import { dateFormat } from "@/shared/format/date";
import { EmailButton, EmailLayout, EmailText } from "./email-layout";
import { renderEmail } from "./render-email";

// Sent once to readers in any zone, so its times stay in UTC.
const { formatDateTime } = dateFormat("UTC");

type RestartNotice = {
    organizationName: string;
    computeName: string;
    serverName: string;
    windowStart: Date;
    timeZone: string;
    url: string | undefined;
};

export function RestartNoticeEmail(notice: RestartNotice) {
    const when = `${formatDateTime(notice.windowStart)} (restart window in ${notice.timeZone})`;
    return (
        <EmailLayout
            preview={`Fastploy restarts ${notice.serverName} on ${when}.`}
            heading={`Planned restart: ${notice.serverName}`}
            footer={`You receive this email as an owner or admin of ${notice.organizationName}.`}
        >
            <EmailText>
                Fastploy restarts {notice.serverName} on {when} to finish installing updates.
            </EmailText>
            <EmailText>
                It is the only Server of {notice.computeName}, so its Apps are unavailable for a few minutes.
            </EmailText>
            <EmailText>
                Change the restart window, or turn automatic restarts off, on the Compute's Updates tab.
            </EmailText>
            {notice.url && <EmailButton href={notice.url}>Open in Fastploy</EmailButton>}
        </EmailLayout>
    );
}

RestartNoticeEmail.PreviewProps = {
    organizationName: "Northwind",
    computeName: "Production",
    serverName: "server-1",
    windowStart: new Date("2026-09-27T07:00:00Z"),
    timeZone: "America/New_York",
    url: "https://fastploy.example/compute/compute-1?tabName=updates",
} satisfies RestartNotice;

export function restartNoticeEmail(notice: RestartNotice) {
    return renderEmail(
        `Planned restart: ${notice.serverName} (${notice.computeName})`,
        <RestartNoticeEmail {...notice} />,
    );
}
