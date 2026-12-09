import { dateFormat } from "@/shared/format/date";
import { escapeHtml } from "../platform/email.service";

// Alert details and emails are stored or sent once, for readers in any zone: their times stay in UTC.
const { formatDateTime } = dateFormat("UTC");

type RestartNotice = {
    organizationName: string;
    computeName: string;
    serverName: string;
    windowStart: Date;
    timeZone: string;
    url: string | undefined;
};

export function restartNoticeEmail(notice: RestartNotice) {
    const subject = `Planned restart: ${notice.serverName} (${notice.computeName})`.replace(/[\r\n]+/g, " ");
    const when = `${formatDateTime(notice.windowStart)} (restart window in ${notice.timeZone})`;
    const lines = [
        `Fastploy restarts ${notice.serverName} on ${when} to finish installing updates.`,
        `It is the only Server of ${notice.computeName}, so its Apps are unavailable for a few minutes.`,
        "Change the restart window, or turn automatic restarts off, on the Compute's Updates tab.",
    ];
    const footer = `You receive this email as an owner or admin of ${notice.organizationName}.`;
    const text = [subject, ...lines, notice.url && `Open in Fastploy: ${notice.url}`, footer]
        .filter(Boolean)
        .join("\n\n");
    const html = [
        `<p><strong>${escapeHtml(subject)}</strong></p>`,
        ...lines.map((line) => `<p>${escapeHtml(line)}</p>`),
        notice.url && `<p><a href="${escapeHtml(notice.url)}">Open in Fastploy</a></p>`,
        `<p>${escapeHtml(footer)}</p>`,
    ]
        .filter(Boolean)
        .join("");
    return { subject, text, html };
}
