import type { Alert } from "@prisma/client";
import { createElement } from "react";
import { dateFormat, formatTimeSince } from "@/shared/format/date";
import { environmentLabel } from "@/shared/format/environment";
import { alertKindLabels, splitDetail } from "@/shared/model/alert.model";
import { AlertEmail } from "../emails/alert-email";
import { renderEmail } from "../emails/render-email";
import type { AlertEvent } from "./alert.service";

// Alert details and emails are stored or sent once, for readers in any zone: their times stay in UTC.
const { formatDateTime } = dateFormat("UTC");

type Named = { id: string; name: string };

type AlertMessageInput = Pick<Alert, "id" | "kind" | "subjectName" | "detail" | "path" | "openedAt" | "resolvedAt"> & {
    organizationName: string;
    app: (Named & { project: Named; environment: Named }) | null;
    compute: Named | null;
};

function heading(alert: AlertMessageInput, event: AlertEvent) {
    const title = `${alertKindLabels[alert.kind]}: ${alert.subjectName}`;
    return event === "OPENED" ? title : `Resolved: ${title}`;
}

/** Emails name the page to open with PUBLIC_URL; without it they still say what happened. */
function link(origin: string | undefined, path: string) {
    return origin ? `${origin}${path}` : undefined;
}

const named = (ref: Named | null | undefined) => (ref ? { id: ref.id, name: ref.name } : null);

function context(alert: AlertMessageInput) {
    return {
        app: named(alert.app),
        project: named(alert.app?.project),
        environment: named(alert.app?.environment),
        compute: named(alert.compute),
    };
}

function contextFacts(alert: AlertMessageInput): [string, string][] {
    const { app, project, environment, compute } = context(alert);
    const facts: [string, string | undefined][] = [
        ["App", app?.name],
        ["Project", project?.name],
        ["Environment", environment ? environmentLabel(environment.name) : undefined],
        ["Compute", compute?.name],
    ];
    return facts.filter((fact): fact is [string, string] => !!fact[1]);
}

/**
 * A detail's first sentence says what is wrong, the next ones what to do. Alert details avoid abbreviations such as
 * "e.g.", which would end it early.
 */
function firstSentence(summary: string) {
    return summary.split(/(?<=[.!?])\s+/)[0];
}

/** A resolution never repeats the fix advice, which no longer applies. */
function body(alert: AlertMessageInput, event: AlertEvent): { lines: string[]; technical?: string } {
    const { summary, technical } = splitDetail(alert.detail);
    if (event === "OPENED" || !alert.resolvedAt) return { lines: [summary].filter(Boolean), technical };
    const resolved = `Resolved at ${formatDateTime(alert.resolvedAt)}, ${formatTimeSince(alert.openedAt, alert.resolvedAt)} after it opened.`;
    return { lines: [resolved, summary && `Was: ${firstSentence(summary)}`].filter(Boolean) };
}

export function alertEmail(alert: AlertMessageInput, event: AlertEvent, origin: string | undefined) {
    const title = heading(alert, event);
    const { lines, technical } = body(alert, event);
    const facts: [string, string][] = [
        ...contextFacts(alert),
        ["Organization", alert.organizationName],
        ["Opened", formatDateTime(alert.openedAt)],
    ];
    return renderEmail(
        title,
        createElement(AlertEmail, {
            title,
            lines,
            technical,
            facts,
            url: link(origin, alert.path),
            settingsUrl: link(origin, "/settings/notifications"),
            organizationName: alert.organizationName,
        }),
    );
}

/** `text` is for Slack and Discord. */
export function alertWebhookMessage(alert: AlertMessageInput, event: AlertEvent, origin: string | undefined) {
    const url = link(origin, alert.path) ?? null;
    const { summary, technical } = splitDetail(alert.detail);
    const { lines, technical: shownTechnical } = body(alert, event);
    const where = contextFacts(alert)
        .map(([label, value]) => `${label}: ${value}`)
        .join(" · ");
    return {
        event: event === "OPENED" ? "alert.opened" : "alert.resolved",
        text: [heading(alert, event), ...lines, shownTechnical, where, url].filter(Boolean).join("\n"),
        organization: alert.organizationName,
        ...context(alert),
        alert: {
            id: alert.id,
            kind: alert.kind,
            title: alertKindLabels[alert.kind],
            subject: alert.subjectName,
            summary,
            technicalDetails: technical ?? null,
            detail: alert.detail,
            url,
            openedAt: alert.openedAt.toISOString(),
            resolvedAt: alert.resolvedAt?.toISOString() ?? null,
        },
    };
}
