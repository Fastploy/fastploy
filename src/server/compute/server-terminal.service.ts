import { gunzipSync, gzipSync } from "node:zlib";
import type { ServerTerminalSessionView, ServerTerminalView } from "@/shared/model/server-terminal.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import type { UserSession } from "@/shared/model/sim-session.model";
import dataAccess from "../adapters/db.client";
import { auth } from "../auth/better-auth";
import platformAuditService from "../platform/platform-audit.service";
import { CryptoUtils } from "../utils/crypto.utils";
import { signalNodeWork } from "./node-work-signal.utils";
import securityActivityService from "./security-activity.service";
import securityPolicyService from "./security-policy.service";

/** What an Agent reports in its hello once it can run `terminal.open`. */
const TERMINAL_CAPABILITY = "terminal";

export const TERMINAL_CONNECT_MS = 2 * 60_000;
const VERIFY_WINDOW_MS = 15 * 60_000;
const MAX_FAILED_CODES = 5;
const SESSIONS_SHOWN = 20;

type OpenTerminalInput = {
    computeId: string;
    nodeId: string;
    reason: string;
    code: string;
    session: UserSession;
    requestHeaders: Headers;
};

class ServerTerminalService {
    /** The Server Agent connects on its next long poll. */
    async open({ computeId, nodeId, reason, code, session, requestHeaders }: OpenTerminalInput) {
        const trimmed = reason.trim();
        if (trimmed.length < 8 || trimmed.length > 500) {
            throw new ServiceException("Give a reason between 8 and 500 characters.");
        }
        const policy = await securityPolicyService.getPolicy(computeId);
        if (!policy.terminalEnabled) throw new ServiceException("The Server terminal is turned off for this Compute.");
        const node = await dataAccess.client.computeNode.findFirst({
            where: { id: nodeId, computeId, status: "ACTIVE" },
            select: { id: true, name: true, capabilities: true },
        });
        if (!node) throw new ServiceException("That Server is not part of this Compute.");
        if (!node.capabilities.includes(TERMINAL_CAPABILITY)) {
            throw new ServiceException("This Server's Agent can't open a terminal yet.");
        }
        await verifyCode(session, code, requestHeaders, node.id);
        const created = await dataAccess.client.serverTerminalSession.create({
            data: { nodeId: node.id, userId: session.userId, userEmail: session.email, reason: trimmed },
            select: { id: true },
        });
        await audit(session, "server.terminal.open", created.id, { server: node.name, reason: trimmed });
        await securityActivityService.record({
            computeId,
            server: node,
            actor: { type: "USER", userId: session.userId, email: session.email },
            action: "server.terminal.open",
            summary: `Opened the Server terminal: ${trimmed}`,
            details: { sessionId: created.id, reason: trimmed },
        });
        signalNodeWork(node.id);
        return { sessionId: created.id };
    }

    async pendingFor(nodeId: string) {
        return dataAccess.client.serverTerminalSession.findFirst({
            where: { nodeId, state: "PENDING", createdAt: { gt: new Date(Date.now() - TERMINAL_CONNECT_MS) } },
            orderBy: { createdAt: "asc" },
            select: { id: true },
        });
    }

    async activate(nodeId: string, sessionId: string) {
        const { count } = await dataAccess.client.serverTerminalSession.updateMany({
            where: {
                id: sessionId,
                nodeId,
                state: "PENDING",
                createdAt: { gt: new Date(Date.now() - TERMINAL_CONNECT_MS) },
            },
            data: { state: "ACTIVE", startedAt: new Date() },
        });
        return count === 1;
    }

    async browserMayAttach(sessionId: string, session: Pick<UserSession, "userId" | "organizationId">) {
        const found = await dataAccess.client.serverTerminalSession.findFirst({
            where: {
                id: sessionId,
                userId: session.userId,
                state: { in: ["PENDING", "ACTIVE"] },
                node: { compute: { organizationId: session.organizationId } },
            },
            select: { id: true },
        });
        return !!found;
    }

    async finish(sessionId: string, endReason: string, recording: { text: string; truncated: boolean } | null) {
        const ended = await dataAccess.client.serverTerminalSession.update({
            where: { id: sessionId },
            data: {
                state: "ENDED",
                endReason,
                endedAt: new Date(),
                // Root shell output of a customer's Server: stored encrypted, like every other customer secret.
                recording: recording ? CryptoUtils.encrypt(gzipSync(recording.text).toString("base64")) : null,
                recordingTruncated: recording?.truncated ?? false,
            },
            select: {
                userId: true,
                userEmail: true,
                startedAt: true,
                node: { select: { compute: { select: { organizationId: true } } } },
            },
        });
        await platformAuditService.record({
            action: "server.terminal.close",
            targetType: "SERVER_TERMINAL_SESSION",
            targetId: sessionId,
            organizationId: ended.node.compute.organizationId,
            actor: { userId: ended.userId, email: ended.userEmail, role: "admin" },
            reason: endReason,
            metadata: {
                seconds: ended.startedAt ? Math.round((Date.now() - ended.startedAt.getTime()) / 1000) : 0,
            },
        });
    }

    async refuse(sessionId: string, reason: string) {
        await dataAccess.client.serverTerminalSession.updateMany({
            where: { id: sessionId, state: "PENDING" },
            data: { state: "ENDED", endReason: reason, endedAt: new Date() },
        });
    }

    async expireUnconnected(now = new Date()) {
        await dataAccess.client.serverTerminalSession.updateMany({
            where: { state: "PENDING", createdAt: { lte: new Date(now.getTime() - TERMINAL_CONNECT_MS) } },
            data: { state: "ENDED", endReason: "The Server did not connect.", endedAt: now },
        });
    }

    async setEnabled(computeId: string, enabled: boolean) {
        await securityPolicyService.getPolicy(computeId);
        await dataAccess.client.computeSecurityPolicy.update({
            where: { computeId },
            data: { terminalEnabled: enabled },
        });
    }

    async getView(computeId: string): Promise<ServerTerminalView> {
        const [policy, nodes, sessions] = await Promise.all([
            securityPolicyService.getPolicy(computeId),
            // Only Servers whose Agent said it opens terminals: the others would end every session at once.
            dataAccess.client.computeNode.findMany({
                where: { computeId, status: "ACTIVE", capabilities: { has: TERMINAL_CAPABILITY } },
                select: { id: true, name: true },
                orderBy: { name: "asc" },
            }),
            this.listSessions(computeId),
        ]);
        return {
            enabled: policy.terminalEnabled,
            servers: nodes,
            sessions,
        };
    }

    private async listSessions(computeId: string): Promise<ServerTerminalSessionView[]> {
        const sessions = await dataAccess.client.serverTerminalSession.findMany({
            where: { node: { computeId } },
            orderBy: { createdAt: "desc" },
            take: SESSIONS_SHOWN,
            select: {
                id: true,
                userEmail: true,
                reason: true,
                state: true,
                endReason: true,
                createdAt: true,
                startedAt: true,
                endedAt: true,
                recordingTruncated: true,
                node: { select: { name: true } },
            },
        });
        // Only whether each has a recording: the bytes load when someone opens one.
        const withRecording = new Set(
            (
                await dataAccess.client.serverTerminalSession.findMany({
                    where: { id: { in: sessions.map(({ id }) => id) }, recording: { not: null } },
                    select: { id: true },
                })
            ).map(({ id }) => id),
        );
        return sessions.map(({ node, createdAt, startedAt, endedAt, state, ...session }) => ({
            ...session,
            state: state as ServerTerminalSessionView["state"],
            serverName: node.name,
            createdAt: createdAt.toISOString(),
            startedAt: startedAt?.toISOString() ?? null,
            endedAt: endedAt?.toISOString() ?? null,
            hasRecording: withRecording.has(session.id),
        }));
    }

    async getRecording(computeId: string, sessionId: string) {
        const session = await dataAccess.client.serverTerminalSession.findFirst({
            where: { id: sessionId, node: { computeId } },
            select: { recording: true },
        });
        if (!session?.recording) throw new ServiceException("This session has no recording.");
        return gunzipSync(Buffer.from(CryptoUtils.decrypt(session.recording), "base64")).toString("utf8");
    }
}

/** Five wrong codes in 15 minutes lock the user out for the rest of that window. */
export async function verifyCode(session: UserSession, code: string, requestHeaders: Headers, nodeId: string) {
    const user = await dataAccess.client.user.findUnique({
        where: { id: session.userId },
        select: { twoFactorEnabled: true },
    });
    if (!user?.twoFactorEnabled) {
        throw new ServiceException("Turn on two-factor authentication in your profile to do this.");
    }
    const failures = await dataAccess.client.platformAuditEvent.count({
        where: {
            actorUserId: session.userId,
            action: "server.terminal.verify",
            outcome: "DENIED",
            createdAt: { gt: new Date(Date.now() - VERIFY_WINDOW_MS) },
        },
    });
    if (failures >= MAX_FAILED_CODES) {
        throw new ServiceException("Too many verification attempts. Try again in 15 minutes.");
    }
    try {
        await auth.api.verifyTOTP({ body: { code, trustDevice: false }, headers: requestHeaders });
    } catch {
        await audit(session, "server.terminal.verify", nodeId, {}, "DENIED");
        throw new ServiceException("That authenticator code is not valid.");
    }
}

function audit(
    session: UserSession,
    action: string,
    targetId: string,
    metadata: Record<string, unknown>,
    outcome: "SUCCESS" | "DENIED" = "SUCCESS",
) {
    return platformAuditService.record({
        action,
        targetType: "SERVER_TERMINAL_SESSION",
        targetId,
        organizationId: session.organizationId,
        actor: { userId: session.userId, email: session.email, role: session.organizationRole },
        outcome,
        metadata,
    });
}

const serverTerminalService = new ServerTerminalService();
export default serverTerminalService;
