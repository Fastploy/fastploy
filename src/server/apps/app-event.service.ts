import type { EventInfoModel } from "@/shared/model/event-info.model";
import dataAccess from "../adapters/db.client";

const KEEP_MS = 7 * 24 * 60 * 60_000;
const LISTED = 200;
const WARNINGS = new Set([
    "EXITED",
    "OOM_KILLED",
    "FAILED",
    "LOST",
    "CHECK_FAILED",
    "START_FAILED",
    "VOLUME_MOVE_FAILED",
    "SCALE_WAITING",
    "SCALE_UNREAD",
]);

/** From PostgreSQL, never from the Compute. */
class AppEventService {
    async listForApp(appId: string): Promise<EventInfoModel[]> {
        const events = await dataAccess.client.appEvent.findMany({
            where: { appId },
            orderBy: [{ at: "desc" }, { createdAt: "desc" }],
            take: LISTED,
            select: { id: true, replicaId: true, reason: true, message: true, at: true },
        });
        return events.map(({ id, replicaId, reason, message, at }) => ({
            id,
            replica: replicaId ?? "",
            eventTime: at,
            note: message,
            reason,
            type: WARNINGS.has(reason) ? "Warning" : "Normal",
            count: 1,
        }));
    }

    async prune(now = new Date()): Promise<void> {
        await dataAccess.client.appEvent.deleteMany({ where: { at: { lt: new Date(now.getTime() - KEEP_MS) } } });
    }
}

const appEventService = new AppEventService();
export default appEventService;
