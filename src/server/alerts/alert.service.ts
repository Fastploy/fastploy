import { randomUUID } from "node:crypto";
import { AlertKind, type Prisma } from "@prisma/client";
import { environmentLabel } from "@/shared/format/environment";
import type { AlertEmailSettingsModel } from "@/shared/model/alert.model";
import { organizationAdminRoles } from "@/shared/model/role-extended.model";
import type { UserSession } from "@/shared/model/sim-session.model";
import { appPath, deploymentPath } from "@/shared/utils/dashboard-paths.utils";
import { UserGroupUtils } from "@/shared/utils/role.utils";
import dataAccess from "../adapters/db.client";
import { isEmailDeliveryEnabled } from "../config/platform-config";
import { liveChanges } from "../utils/live-changes.utils";
import { eachApart } from "../utils/pass.utils";

export type AlertEvent = "OPENED" | "RESOLVED";

export type AlertInput = {
    organizationId: string;
    kind: AlertKind;
    subjectId: string;
    subjectName: string;
    path: string;
    detail: string;
    appId?: string;
    computeId?: string;
};

type OpenAlert = { subjectId: string; computeId: string | null };

/** Every other recipient is a User id. */
export const WEBHOOK_RECIPIENT_PREFIX = "webhook:";

/** Resolved Alerts stay on the Alerts page this long. */
const RESOLVED_VISIBLE_MS = 7 * 24 * 60 * 60_000;
/** A flapping check can resolve many Alerts in a week; the Alerts page lists the newest of them. */
const MAX_RESOLVED_LISTED = 200;
const OPENED_FIRST = { openedAt: "desc" } as const;
/** The resolved list shows when each Alert resolved, so the newest resolved comes first and the cap keeps those. */
const RESOLVED_FIRST = { resolvedAt: "desc" } as const;
const BACKUP_KINDS = Object.values(AlertKind).filter((kind) => kind.startsWith("BACKUP"));
const MAX_DETAIL_LENGTH = 500;
const ALERT_WRITE_CONCURRENCY = 4;

/** Owners and admins who have not turned their Alert emails off, with an address they proved is theirs. */
export const alertEmailRecipients = {
    alertEmails: true,
    role: { in: organizationAdminRoles },
    user: { emailVerified: true, banned: false, deletedAt: null },
} satisfies Prisma.MemberWhereInput;

/** So two Projects' "web" never read alike. */
export function appSubjectName(
    name: string,
    app: { project: { name: string }; environment: { name: string } },
): string {
    return `${name} (${app.project.name} · ${environmentLabel(app.environment.name)})`;
}

/** Says which name is the Server's and which the Compute's, since a customer may give both the same one. */
export function serverSubjectName(server: string | null, compute: string): string {
    return server ? `Server ${server} on Compute ${compute}` : `A Server on Compute ${compute}`;
}

export function computeSubjectName(compute: string): string {
    return `Compute ${compute}`;
}

/**
 * A subject has at most one open Alert per kind, so seeing a problem again never notifies again. There are no
 * reminders: an Alert notifies once when it opens and once when it resolves; in between its detail follows the problem
 * without notifying.
 */
function publishAlert(alert: { id: string; organizationId: string; appId?: string | null; kind: AlertKind }) {
    liveChanges.publish({
        topic: "alert",
        id: alert.id,
        organizationId: alert.organizationId,
        ...(alert.appId ? { appId: alert.appId } : {}),
        ...(alert.kind.startsWith("BACKUP") ? { kind: "backup" as const } : {}),
    });
}

class AlertService {
    async open(input: AlertInput): Promise<void> {
        const id = randomUUID();
        const alert = { ...input, id, detail: input.detail.slice(0, MAX_DETAIL_LENGTH), openKey: openKey(input) };
        await dataAccess.client.$transaction(async (tx) => {
            // ON CONFLICT DO NOTHING: an Alert already open for this subject and kind stays the only one.
            const { count } = await tx.alert.createMany({ data: [alert], skipDuplicates: true });
            if (count === 1) await queueDeliveries(tx, id, input.organizationId, "OPENED");
            else
                await tx.alert.updateMany({
                    where: { openKey: alert.openKey },
                    data: { detail: alert.detail, subjectName: alert.subjectName, path: alert.path },
                });
        });
        publishAlert({ id, organizationId: input.organizationId, appId: input.appId, kind: input.kind });
    }

    /** `quietly` closes an Alert another one took over, which sends no "Resolved" message: nothing got better. */
    async resolve(kind: AlertKind, subjectId: string, quietly = false): Promise<void> {
        let resolved: { id: string; organizationId: string; appId: string | null; kind: AlertKind } | undefined;
        await dataAccess.client.$transaction(async (tx) => {
            const alert = await tx.alert.findUnique({
                where: { openKey: openKey({ kind, subjectId }) },
                select: { id: true, organizationId: true, appId: true },
            });
            if (!alert) return;
            resolved = { ...alert, kind };
            const { count } = await tx.alert.updateMany({
                where: { id: alert.id, resolvedAt: null },
                data: { openKey: null, resolvedAt: new Date() },
            });
            if (count === 1 && !quietly) await queueDeliveries(tx, alert.id, alert.organizationId, "RESOLVED");
        });
        if (resolved) publishAlert(resolved);
    }

    /**
     * `covers` limits resolving to subjects the check could look at, so an unreachable Compute never resolves its
     * Alerts. `quietly` closes without a "Resolved" message, because another Alert took over.
     */
    async reconcile(
        kind: AlertKind,
        problems: AlertInput[],
        covers: (alert: OpenAlert) => boolean = () => true,
        quietly: (alert: OpenAlert) => boolean = () => false,
    ): Promise<void> {
        const open = await dataAccess.client.alert.findMany({
            where: { kind, resolvedAt: null },
            select: { subjectId: true, computeId: true, detail: true, subjectName: true, path: true },
        });
        const opened = new Map(open.map((alert) => [alert.subjectId, alert]));
        // A renamed Server or App changes its name and the link that opens it, which the open Alert takes too.
        const changed = ({ subjectId, detail, subjectName, path }: AlertInput) => {
            const alert = opened.get(subjectId);
            return (
                alert?.detail !== detail.slice(0, MAX_DETAIL_LENGTH) ||
                alert.subjectName !== subjectName ||
                alert.path !== path
            );
        };
        const fresh = Map.groupBy(problems.filter(changed), ({ subjectId }) => subjectId);
        const current = new Set(problems.map(({ subjectId }) => subjectId));
        const gone = open.filter((alert) => !current.has(alert.subjectId) && covers(alert));
        // Each subject is its own transaction; a few at a time keep them inside the connection pool.
        const changes = [
            ...Array.from(fresh, ([subjectId, [problem]]) => ({ subjectId, write: () => this.open(problem) })),
            ...gone.map((alert) => ({
                subjectId: alert.subjectId,
                write: () => this.resolve(kind, alert.subjectId, quietly(alert)),
            })),
        ];
        await eachApart(
            changes,
            ALERT_WRITE_CONCURRENCY,
            ({ subjectId }) => `[Alerts] The ${kind} Alert of ${subjectId} was not written.`,
            ({ write }) => write(),
        );
    }

    /**
     * Never throws: an Alert must not affect the Deployment or watch that saw it. One about a Deployment opens that
     * Deployment's page, the rest the App.
     */
    async openForApp(appId: string, kind: AlertKind, detail: string, deploymentId?: string): Promise<void> {
        try {
            const app = await dataAccess.client.app.findUnique({
                where: { id: appId },
                select: {
                    name: true,
                    projectId: true,
                    environmentId: true,
                    previewSourceAppId: true,
                    project: { select: { name: true, organizationId: true } },
                    environment: { select: { name: true, computeId: true, type: true } },
                },
            });
            // A preview, of an App or of a whole Environment, runs a pull request's unreviewed code; its
            // failures belong on the pull request, not in the owners' inboxes.
            if (!app || app.previewSourceAppId || app.environment.type === "PREVIEW") return;
            await this.open({
                organizationId: app.project.organizationId,
                kind,
                subjectId: appId,
                subjectName: appSubjectName(app.name, app),
                path: deploymentId ? deploymentPath(deploymentId) : appPath({ ...app, appId }),
                detail,
                appId,
                computeId: app.environment.computeId,
            });
        } catch (error) {
            console.warn(`[Alerts] Could not open ${kind} for App ${appId}.`, error);
        }
    }

    /**
     * The App is being deleted, so its open Alerts resolve and send their "Resolved" message. Those still to send keep
     * their row without the App, since deleting the App's rows deletes its Alerts and their deliveries.
     */
    async resolveForDeletedApp(appId: string): Promise<void> {
        const open = await dataAccess.client.alert.findMany({
            where: { appId, resolvedAt: null },
            select: { kind: true, subjectId: true },
        });
        for (const { kind, subjectId } of open) await this.resolve(kind, subjectId);
        await dataAccess.client.alert.updateMany({
            where: { appId, deliveries: { some: { sentAt: null } } },
            data: { appId: null },
        });
    }

    /** Never throws, like `openForApp`. */
    async resolveForApp(appId: string, kind: AlertKind): Promise<void> {
        await this.resolve(kind, appId).catch((error) =>
            console.warn(`[Alerts] Could not resolve ${kind} for App ${appId}.`, error),
        );
    }

    /**
     * Every open Alert this person sees, and the newest of those resolved in the last seven days. Open ones are never
     * capped, so an old open Alert still counts in the sidebar and Needs attention; visibility is part of the query, so
     * Alerts someone else sees cannot crowd theirs out.
     */
    async getVisible(session: UserSession) {
        const where = { organizationId: session.organizationId, ...visibleAlertsWhere(session) };
        const select = {
            id: true,
            kind: true,
            subjectName: true,
            path: true,
            detail: true,
            appId: true,
            openedAt: true,
            resolvedAt: true,
            reads: { where: { userId: session.userId }, select: { readAt: true } },
        } satisfies Prisma.AlertSelect;
        const [open, resolved] = await Promise.all([
            dataAccess.client.alert.findMany({ where: { ...where, resolvedAt: null }, orderBy: OPENED_FIRST, select }),
            dataAccess.client.alert.findMany({
                where: { ...where, resolvedAt: { gte: new Date(Date.now() - RESOLVED_VISIBLE_MS) } },
                orderBy: RESOLVED_FIRST,
                take: MAX_RESOLVED_LISTED,
                select,
            }),
        ]);
        return [...open, ...resolved]
            .sort((a, b) => b.openedAt.getTime() - a.openedAt.getTime())
            .map(({ reads, ...alert }) => ({ ...alert, read: reads.length > 0 }));
    }

    /** Alerts this person does not see, of their Organization or not, are ignored. */
    async setRead(session: UserSession, alertIds: string[], read: boolean) {
        const alerts = await dataAccess.client.alert.findMany({
            where: { organizationId: session.organizationId, id: { in: alertIds }, ...visibleAlertsWhere(session) },
            select: { id: true },
        });
        const ids = alerts.map(({ id }) => id);
        const { userId } = session;
        if (read) {
            await dataAccess.client.alertRead.createMany({
                data: ids.map((alertId) => ({ alertId, userId })),
                skipDuplicates: true,
            });
        } else {
            await dataAccess.client.alertRead.deleteMany({ where: { userId, alertId: { in: ids } } });
        }
    }

    async getEmailSettings(organizationId: string, userId: string): Promise<AlertEmailSettingsModel> {
        const member = await dataAccess.client.member.findUniqueOrThrow({
            where: { organizationId_userId: { organizationId, userId } },
            select: { alertEmails: true, organization: { select: { alertEmails: true } } },
        });
        return { organization: member.organization.alertEmails, me: member.alertEmails };
    }

    async saveEmailSettings(organizationId: string, userId: string, settings: AlertEmailSettingsModel) {
        await dataAccess.client.$transaction([
            dataAccess.client.organization.update({
                where: { id: organizationId },
                data: { alertEmails: settings.organization },
            }),
            dataAccess.client.member.update({
                where: { organizationId_userId: { organizationId, userId } },
                data: { alertEmails: settings.me },
            }),
        ]);
    }
}

/**
 * The Alerts a person sees: owners and admins every one; anyone else an App's Alerts for the Apps they may read, and a
 * Backup's only with access to Backups. A Server's or a Domain's Alert without an App stays with owners and admins.
 */
export function visibleAlertsWhere(session: UserSession): Prisma.AlertWhereInput {
    if (UserGroupUtils.isAdmin(session)) return {};
    const backups = UserGroupUtils.sessionHasAccessToBackups(session);
    const readable = (session.userGroup?.roleProjectPermissions ?? [])
        .flatMap(({ project }) => project?.apps?.map(({ id }) => id) ?? [])
        .filter((appId) => UserGroupUtils.sessionHasReadAccessForApp(session, appId));
    const appAlerts: Prisma.AlertWhereInput = {
        appId: { in: readable },
        ...(!backups && { kind: { notIn: BACKUP_KINDS } }),
    };
    return { OR: backups ? [appAlerts, { appId: null, kind: { in: BACKUP_KINDS } }] : [appAlerts] };
}

function openKey({ kind, subjectId }: Pick<AlertInput, "kind" | "subjectId">) {
    return `${kind}:${subjectId}`;
}

async function queueDeliveries(
    tx: Prisma.TransactionClient,
    alertId: string,
    organizationId: string,
    event: AlertEvent,
) {
    const organization = await tx.organization.findUniqueOrThrow({
        where: { id: organizationId },
        select: {
            alertEmails: true,
            notificationWebhooks: { where: { events: { has: "alerts" } }, select: { id: true } },
            members: { where: alertEmailRecipients, select: { userId: true } },
        },
    });
    const emails =
        organization.alertEmails && isEmailDeliveryEnabled() ? organization.members.map(({ userId }) => userId) : [];
    const webhooks = organization.notificationWebhooks.map(({ id }) => `${WEBHOOK_RECIPIENT_PREFIX}${id}`);
    const recipients = [...emails, ...webhooks];
    await tx.alertDelivery.createMany({
        data: recipients.map((recipient) => ({ alertId, event, recipient })),
        skipDuplicates: true,
    });
}

const alertService = new AlertService();
export default alertService;
