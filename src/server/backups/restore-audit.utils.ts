import platformAuditService from "@/server/platform/platform-audit.service";
import { ServiceException } from "@/shared/model/service.exception.model";
import type { UserSession } from "@/shared/model/sim-session.model";

/** The request is recorded before anything starts, then whether Fastploy accepted it. */
export async function auditRestoreRequest<T extends { id: string } | undefined>(
    session: UserSession,
    target: { action: string; targetType: string; targetId: string },
    metadata: Record<string, unknown>,
    start: () => Promise<T>,
): Promise<T> {
    const event = {
        ...target,
        actor: { userId: session.userId, email: session.email, role: session.organizationRole },
        organizationId: session.organizationId,
    };
    await platformAuditService.record({ ...event, action: `${target.action}.requested`, metadata });
    try {
        const restore = await start();
        await platformAuditService.record({
            ...event,
            metadata: restore ? { ...metadata, restoreId: restore.id } : metadata,
        });
        return restore;
    } catch (error) {
        const reason = error instanceof ServiceException ? error.message : "Restore request failed.";
        await platformAuditService.record({ ...event, outcome: "FAILURE", reason, metadata });
        throw error;
    }
}
