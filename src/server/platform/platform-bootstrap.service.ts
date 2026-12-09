import { createHash, timingSafeEqual } from "node:crypto";
import type { AuthenticatedIdentity } from "@/shared/model/platform-session.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import platformAuditService from "./platform-audit.service";

const CLAIM_ID = "platform-owner-bootstrap";
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 15 * 60 * 1_000;

function digest(value: string) {
    return createHash("sha256").update(value).digest();
}

function tokenMatches(provided: string, expected: string) {
    const providedDigest = digest(provided);
    const expectedDigest = digest(expected);
    return providedDigest.length === expectedDigest.length && timingSafeEqual(providedDigest, expectedDigest);
}

class PlatformBootstrapService {
    async getStatus() {
        const claim = await dataAccess.client.platformBootstrapClaim.findUnique({
            where: { id: CLAIM_ID },
            select: { claimedAt: true, claimedBy: { select: { email: true } } },
        });
        return { claimed: !!claim, claimedAt: claim?.claimedAt, claimedByEmail: claim?.claimedBy.email };
    }

    async claim(identity: AuthenticatedIdentity, token: string, context: { ipAddress?: string; userAgent?: string }) {
        const expected = process.env.FP_PLATFORM_BOOTSTRAP_TOKEN;
        if (!expected || expected.length < 32) {
            throw new ServiceException("Claiming isn't set up on this Fastploy.");
        }
        const existing = await dataAccess.client.platformBootstrapClaim.findUnique({ where: { id: CLAIM_ID } });
        if (existing) throw new ServiceException("This Fastploy already has an owner.");

        const recentFailures = await dataAccess.client.platformAuditEvent.count({
            where: {
                action: "platform.bootstrap.claim",
                outcome: "DENIED",
                createdAt: { gte: new Date(Date.now() - FAILURE_WINDOW_MS) },
                OR: [
                    { actorUserId: identity.userId },
                    ...(context.ipAddress ? [{ ipAddress: context.ipAddress }] : []),
                ],
            },
        });
        if (recentFailures >= MAX_FAILURES) {
            throw new ServiceException("Too many failed attempts. Try again later.");
        }

        if (!tokenMatches(token.trim(), expected)) {
            await platformAuditService.record({
                actor: identity,
                action: "platform.bootstrap.claim",
                targetType: "PLATFORM",
                outcome: "DENIED",
                reason: "Invalid bootstrap token",
                ipAddress: context.ipAddress,
                userAgent: context.userAgent,
            });
            throw new ServiceException("That claim token didn't work. Check it and try again.");
        }

        const tokenFingerprint = digest(expected).toString("hex").slice(0, 16);
        try {
            await dataAccess.client.$transaction(async (tx) => {
                await tx.platformBootstrapClaim.create({
                    data: { id: CLAIM_ID, claimedByUserId: identity.userId, tokenFingerprint },
                });
                await tx.user.update({ where: { id: identity.userId }, data: { role: "platform_owner" } });
                await tx.session.deleteMany({
                    where: { userId: identity.userId, id: { not: identity.sessionId } },
                });
                await tx.platformAuditEvent.create({
                    data: {
                        actorUserId: identity.userId,
                        actorEmail: identity.email,
                        actorRole: "platform_owner",
                        action: "platform.bootstrap.claim",
                        targetType: "PLATFORM",
                        targetId: CLAIM_ID,
                        outcome: "SUCCESS",
                        reason: "Initial platform owner claimed",
                        ipAddress: context.ipAddress?.slice(0, 128),
                        userAgent: context.userAgent?.slice(0, 500),
                    },
                });
            });
        } catch (error) {
            if (await dataAccess.client.platformBootstrapClaim.findUnique({ where: { id: CLAIM_ID } })) {
                throw new ServiceException("This Fastploy already has an owner.");
            }
            throw error;
        }
    }
}

const platformBootstrapService = new PlatformBootstrapService();
export default platformBootstrapService;
