import type { AlertKind } from "@prisma/client";
import type { AlertRow } from "@/shared/contracts/app/alerts";
import { alertRank, alertTone, wholeAppId } from "../overview/overview.utils";

/**
 * An App's open Alerts as one row, worst first: a Replica that keeps crashing also fails the App's
 * Deployment, and that is one problem. A Volume's Alerts keep their own row and name.
 */
function byApp(alerts: AlertRow[]): AlertRow[][] {
    const rows = new Map<string, AlertRow[]>();
    for (const alert of alerts) {
        const key = wholeAppId(alert) ?? alert.id;
        rows.set(key, [...(rows.get(key) ?? []), alert]);
    }
    return [...rows.values()].map((row) => row.toSorted((a, b) => alertRank(a.kind) - alertRank(b.kind)));
}

/**
 * The Alerts page's two lists: open ones, one row per App, unread first as they were at `readAtLoad`; resolved ones,
 * newest resolved first.
 */
export function alertQueues(alerts: AlertRow[], readAtLoad: ReadonlySet<string>) {
    const wasRead = (row: AlertRow[]) => Number(row.every(({ id }) => readAtLoad.has(id)));
    const open = byApp(alerts.filter(({ resolvedAt }) => !resolvedAt)).toSorted((a, b) => wasRead(a) - wasRead(b));
    // Each row says when it resolved, so the newest resolved comes first, whenever it opened.
    const resolved = alerts
        .filter(({ resolvedAt }) => resolvedAt)
        .toSorted((a, b) => new Date(b.resolvedAt ?? 0).getTime() - new Date(a.resolvedAt ?? 0).getTime())
        .map((alert) => [alert]);
    return { open, resolved };
}

export const isRowRead = (row: AlertRow[]) => row.every(({ read }) => read);

/** The line under the Open tab: "2 unread · 1 read", "All 3 read", or "Nothing open". */
export function unreadLine(open: AlertRow[][]) {
    if (open.length === 0) return "Nothing open";
    const unread = open.filter((row) => !isRowRead(row)).length;
    if (unread === 0) return `All ${open.length} read`;
    return unread === open.length ? `${unread} unread` : `${unread} unread · ${open.length - unread} read`;
}

/**
 * Kinds about a Server or a Compute, whose subject the server names "Server … on Compute …" or "Compute …". A Volume
 * image a Server keeps but Fastploy does not know is the Server's Alert (runtime-alerts.utils.ts `serverAlert`).
 */
const onCompute = (kind: AlertKind) =>
    kind.startsWith("SERVER_") ||
    kind === "VOLUME_UNHEALTHY" ||
    kind === "SYSTEM_UPDATE_FAILED" ||
    kind === "FASTPLOY_UPDATE_FAILED" ||
    kind === "COMPUTE_CREDENTIALS_EXPIRING";

/**
 * An Alert's subject as its name and where it lives, split from the one name the server writes (alert.service.ts):
 * "api (Parcelwise · Production)" for anything of an App, "Server fsn-3 on Compute Falkenstein" or "Compute
 * Falkenstein" for a Server's or a Compute's. A Server's lives on "Compute Falkenstein", worded so, since a Server and
 * its Compute may share a name. Any other subject is its name alone, brackets and all.
 */
export function splitSubject({ kind, appId, subjectName }: Pick<AlertRow, "kind" | "appId" | "subjectName">): {
    name: string;
    where?: string;
} {
    if (appId) {
        const app = /^(.+) \(([^()]+ · [^()]+)\)$/.exec(subjectName);
        if (app) return { name: app[1], where: app[2] };
    }
    if (onCompute(kind)) {
        const server = /^(?:Server (.+?)|(A Server)) on Compute (.+)$/.exec(subjectName);
        if (server) return { name: server[1] ?? server[2], where: `Compute ${server[3]}` };
        const compute = /^Compute (.+)$/.exec(subjectName);
        if (compute) return { name: compute[1], where: "Compute" };
        // Alerts stored before the server named Servers that way read "fsn-3 (Falkenstein)".
        const stored = /^([^()]+) \((.+)\)$/.exec(subjectName);
        if (stored) return { name: stored[1], where: `Compute ${stored[2]}` };
    }
    return { name: subjectName };
}

const queryOf = (path: string) => new URLSearchParams(path.split("?")[1]);

/** Whether the Alert's link opens one Server (dashboard-paths.utils.ts `serverPath`) rather than its whole Compute. */
const opensServer = (path: string) => queryOf(path).has("server");

/**
 * Whether it opens its Compute's Security tab, as a sign-in Alert does: the tab lists every Server's sign-ins, so the
 * action names the tab, not the Compute, whose name may be another Server's.
 */
const opensSecurity = (path: string) => queryOf(path).get("tabName") === "security";

/** The main action's words: where `path` leads, by what the Alert is about. */
export function openLabel(alert: AlertRow) {
    const subject = splitSubject(alert);
    if (alert.kind === "BACKUP_CLEANUP_FAILED") return "Open Integrations";
    if (alert.kind.startsWith("BACKUP_")) return "Open Backups";
    if (!onCompute(alert.kind)) return `Open ${subject.name}`;
    if (opensSecurity(alert.path)) return "Open Security";
    if (subject.where === "Compute") return `Open Compute ${subject.name}`;
    if (opensServer(alert.path)) return `Open Server ${subject.name}`;
    return `Open ${subject.where ?? `Compute ${subject.name}`}`;
}

const RESOLVES_WHEN: Partial<Record<AlertKind, string>> = {
    BACKUP_CLEANUP_FAILED: "Fastploy tries again every day, and closes this once they are deleted.",
    SERVER_SIGN_IN: "Closes 24 hours after the last sign-in.",
    SERVER_WORK_FAILED: "Closes after a day without a failed work item.",
    DEPLOYMENT_FAILED: "Resolves when the next one succeeds.",
    BACKUP_FAILED: "Resolves when the next Backup, or after a failed Test restore the next test, succeeds.",
    CRON_JOB_FAILED: "Resolves when the next one succeeds.",
};

/** What closes an open Alert, as the server decides it for its kind. */
export const resolvesWhen = (kind: AlertKind) => RESOLVES_WHEN[kind] ?? "Resolves on its own when the problem is gone.";

/** Whether resolving notifies too: a sign-in Alert only tells when it opens. */
export const notifiesOnResolve = (kind: AlertKind) => kind !== "SERVER_SIGN_IN";

/** The ids to mark in one request each, so marking hundreds never sends one long body. */
export function chunked<T>(items: T[], size = 200): T[][] {
    const chunks: T[][] = [];
    for (let start = 0; start < items.length; start += size) chunks.push(items.slice(start, start + size));
    return chunks;
}

/** Red for what takes something down or failed, amber for what only needs a look, as on the Overview. */
export const toneOf = (row: AlertRow[]) => alertTone(row[0].kind);

/**
 * Who hears of an Alert, as far as the reader can know: an admin reads the Organization's Alert emails
 * (`loading` until then); anyone else, or an admin whose read failed, gets the general rule.
 */
export type AlertEmailState = "on" | "off" | "unavailable" | "loading" | "general";

export function alertEmailState(
    canManage: boolean,
    read: { data?: { emailAvailable: boolean; alertEmails: { organization: boolean } }; error?: unknown },
): AlertEmailState {
    if (!canManage || (read.error && !read.data)) return "general";
    if (!read.data) return "loading";
    if (!read.data.alertEmails.organization) return "off";
    return read.data.emailAvailable ? "on" : "unavailable";
}
