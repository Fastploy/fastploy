import dataAccess from "@/server/adapters/db.client";

const ACTIVITY_RETENTION_DAYS = 90;

/** Run daily by the worker; returns how many went. */
export async function pruneActivity(now = new Date()): Promise<number> {
    const before = new Date(now.getTime() - ACTIVITY_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    const { count } = await dataAccess.client.activityEvent.deleteMany({ where: { createdAt: { lt: before } } });
    return count;
}
