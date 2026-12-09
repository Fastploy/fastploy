import { createHash, randomBytes } from "node:crypto";
import type { Prisma } from "@prisma/client";
import dataAccess from "@/server/adapters/db.client";
import { auth } from "@/server/auth/better-auth";
import type { OperatorChange } from "@/shared/model/operator-change.model";
import type { PlatformSession } from "@/shared/model/platform-session.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import platformAuditService from "./platform-audit.service";

type StepUpContext = { ipAddress?: string; userAgent?: string };
type SessionDatabase = Pick<Prisma.TransactionClient, "session">;

/**
 * The change spends the confirmation once its input and rules pass, in its transaction when it has one, so a refused
 * change leaves the confirmation for the next try.
 */
export interface OperatorConfirmation {
    request: StepUpContext;
    spend(database?: SessionDatabase): Promise<void>;
}
const STEP_UP_WINDOW_MS = 15 * 60 * 1_000;
const STEP_UP_GRANT_MS = 2 * 60 * 1_000;
const MAX_FAILED_STEP_UPS = 5;
/** Its hash together with the one change it confirms, so it spends on no other. */
const hashGrant = (grant: string, change: OperatorChange) =>
    createHash("sha256").update(`${change.action}\n${change.target}\n${grant}`).digest("hex");

class PlatformStepUpService {
    async issue(
        session: PlatformSession,
        code: string,
        change: OperatorChange,
        requestHeaders: Headers,
        context: StepUpContext,
    ) {
        if (!session.twoFactorEnabled) {
            throw new ServiceException("Turn on two-factor authentication to make changes here.");
        }
        const recentFailures = await dataAccess.client.platformAuditEvent.count({
            where: {
                actorUserId: session.userId,
                action: "operator.step_up",
                outcome: "DENIED",
                createdAt: { gt: new Date(Date.now() - STEP_UP_WINDOW_MS) },
            },
        });
        if (recentFailures >= MAX_FAILED_STEP_UPS) {
            throw new ServiceException("Too many verification attempts. Try again in 15 minutes.");
        }

        try {
            await auth.api.verifyTOTP({ body: { code, trustDevice: false }, headers: requestHeaders });
        } catch {
            await platformAuditService.record({
                actor: session,
                action: "operator.step_up",
                targetType: "PLATFORM_SESSION",
                targetId: session.sessionId,
                outcome: "DENIED",
                reason: "Invalid authenticator code",
                ...context,
            });
            throw new ServiceException("That code didn't work. Enter the current code from your authenticator app.");
        }

        const grant = randomBytes(32).toString("base64url");
        const stored = await dataAccess.client.session.updateMany({
            where: { id: session.sessionId, userId: session.userId, expiresAt: { gt: new Date() } },
            data: {
                operatorStepUpHash: hashGrant(grant, change),
                operatorStepUpExpiresAt: new Date(Date.now() + STEP_UP_GRANT_MS),
            },
        });
        if (stored.count !== 1) throw new ServiceException("Your session expired. Sign in again.");
        await platformAuditService.record({
            actor: session,
            action: "operator.step_up",
            targetType: "PLATFORM_SESSION",
            targetId: session.sessionId,
            reason: "Destructive operator action verified",
            metadata: { change: change.action, target: change.target },
            ...context,
        });
        return grant;
    }

    async isActive(session: PlatformSession, grant: string | undefined, change: OperatorChange) {
        if (!grant) return false;
        const active = await dataAccess.client.session.count({
            where: {
                id: session.sessionId,
                userId: session.userId,
                operatorStepUpHash: hashGrant(grant, change),
                operatorStepUpExpiresAt: { gt: new Date() },
            },
        });
        return active === 1;
    }

    /**
     * Inside a change's transaction, a change that fails afterwards gives it back. The denial is recorded outside that
     * transaction, so it stays when the change rolls back.
     */
    async spend(
        session: PlatformSession,
        grant: string,
        change: OperatorChange,
        context: StepUpContext,
        database: SessionDatabase = dataAccess.client,
    ) {
        const consumed = await database.session.updateMany({
            where: {
                id: session.sessionId,
                userId: session.userId,
                operatorStepUpHash: hashGrant(grant, change),
                operatorStepUpExpiresAt: { gt: new Date() },
            },
            data: { operatorStepUpHash: null, operatorStepUpExpiresAt: null },
        });
        if (consumed.count !== 1) {
            await platformAuditService.record({
                actor: session,
                action: "operator.step_up.consume",
                targetType: "PLATFORM_SESSION",
                targetId: session.sessionId,
                outcome: "DENIED",
                reason: "Invalid, expired, already-used, or another change's operator verification",
                metadata: { change: change.action, target: change.target },
                ...context,
            });
            throw new ServiceException("Your verification expired. Verify again.");
        }
    }
}

const platformStepUpService = new PlatformStepUpService();
export default platformStepUpService;
