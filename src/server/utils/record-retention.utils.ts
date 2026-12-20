import dataAccess from "@/server/adapters/db.client";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Only a Server's latest round is read, and its answers arrive within seconds. */
const PROBE_RETENTION_DAYS = 1;
/** Kept past GitHub's redelivery window, so a redelivered event is still recognised. */
const WEBHOOK_DELIVERY_RETENTION_DAYS = 30;
/** A resolved Alert shows for 7 days and its notifications are sent by then. */
const RESOLVED_ALERT_RETENTION_DAYS = 30;
/**
 * A Backup that failed or was cancelled, or whose data its schedule's retention deleted, is history only. By then the
 * daily sweep of Fastploy Backups has long removed any object it left, which it finds through these rows.
 */
const BACKUP_HISTORY_RETENTION_DAYS = 30;

/**
 * Run daily by the worker: the rows that otherwise grow for as long as Fastploy runs, with Servers, pushes, Alerts,
 * sign-ins and Backups. Returns how many of each went.
 */
export async function pruneExpiredRecords(now = new Date()) {
    const daysAgo = (days: number) => new Date(now.getTime() - days * DAY_MS);
    const client = dataAccess.client;
    const historyBefore = daysAgo(BACKUP_HISTORY_RETENTION_DAYS);
    const [probes, webhookDeliveries, alerts, sessions, verifications, backupRuns] = await Promise.all([
        client.serverReachabilityProbe.deleteMany({ where: { sentAt: { lt: daysAgo(PROBE_RETENTION_DAYS) } } }),
        client.gitHubWebhookDelivery.deleteMany({
            where: { createdAt: { lt: daysAgo(WEBHOOK_DELIVERY_RETENTION_DAYS) }, status: { not: "PROCESSING" } },
        }),
        client.alert.deleteMany({ where: { resolvedAt: { lt: daysAgo(RESOLVED_ALERT_RETENTION_DAYS) } } }),
        client.session.deleteMany({ where: { expiresAt: { lt: now } } }),
        client.verification.deleteMany({ where: { expiresAt: { lt: now } } }),
        client.backupRun.deleteMany({
            where: {
                OR: [
                    {
                        status: { in: ["FAILED", "CANCELLED"] },
                        createdAt: { lt: historyBefore },
                        artifact: { is: null },
                    },
                    // A restore taken from the Backup, or a Backup built on it, still names it.
                    {
                        artifact: {
                            is: {
                                deletedAt: { lt: historyBefore },
                                restoreRuns: { none: {} },
                                childArtifacts: { none: {} },
                            },
                        },
                    },
                ],
            },
        }),
    ]);
    return {
        probes: probes.count,
        webhookDeliveries: webhookDeliveries.count,
        alerts: alerts.count,
        sessions: sessions.count,
        verifications: verifications.count,
        backupRuns: backupRuns.count,
    };
}
