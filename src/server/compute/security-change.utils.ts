import securityActivityService from "@/server/compute/security-activity.service";
import platformAuditService from "@/server/platform/platform-audit.service";
import type { UserSession } from "@/shared/model/sim-session.model";

export async function auditSecurityChange(
    session: UserSession,
    computeId: string,
    change: { action: string; summary: string; metadata: Record<string, unknown> },
    server?: { id: string; name: string },
) {
    const { action, summary, metadata } = change;
    await platformAuditService.record({
        action,
        targetType: "COMPUTE",
        targetId: computeId,
        organizationId: session.organizationId,
        actor: { userId: session.userId, email: session.email, role: session.organizationRole },
        metadata,
    });
    await securityActivityService.record({
        computeId,
        server,
        actor: { type: "USER", userId: session.userId, email: session.email },
        action,
        summary,
        details: metadata,
    });
}
