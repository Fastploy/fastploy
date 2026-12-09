import { Prisma } from "@prisma/client";
import dataAccess from "../adapters/db.client";
import { PlatformDomainConfigUtils } from "../domains/platform-domain-config.utils";
import { REQUEST_TARGET_HEADER } from "../utils/http-headers.utils";
import { AgentIdentityUtils } from "./agent-identity.utils";

/** A signed request's time may be this far from the control plane's, either way. */
const CLOCK_SKEW_SECONDS = 120;
/** How long a nonce is kept: well past the clock window, so no replay outlives its record. */
const NONCE_LIFETIME_MS = 10 * 60_000;

export const AGENT_PROTOCOL_MOUNT = "/api/agent";

/** Each scope is its own namespace, so neither can spend the other. */
type NonceScope = "request" | "challenge";

/**
 * Every refusal is answered the same way, so a caller learns nothing about which check failed; the reason is for tests
 * and logs.
 */
export class AgentRequestRefusedError extends Error {
    constructor(readonly reason: "malformed" | "clock" | "unknown" | "revoked" | "signature" | "replayed") {
        super("The signed request is refused.");
        this.name = AgentRequestRefusedError.name;
    }
}

/**
 * The header is never trusted alone: it must equal the path and query the handler is answering, and only a target no
 * parser would rewrite is accepted.
 */
function signedTarget(request: Request) {
    const target = request.headers.get(REQUEST_TARGET_HEADER) ?? "";
    const url = new URL(request.url);
    if (!target.startsWith(`${AGENT_PROTOCOL_MOUNT}/`) || target !== url.pathname + url.search) return undefined;
    const signed = target.slice(AGENT_PROTOCOL_MOUNT.length);
    return AgentIdentityUtils.isCanonicalTarget(signed) ? signed : undefined;
}

export const agentsHost = () => `agents.${PlatformDomainConfigUtils.name()}`;

class AgentRequestService {
    /** The nonce is recorded only after every other check, once across every API instance, so a replay is refused. */
    async authenticate(request: Request, body: Uint8Array, now = new Date()) {
        const header = AgentIdentityUtils.parseSignedRequest(request.headers.get("authorization"));
        const target = signedTarget(request);
        if (!header || target === undefined) throw new AgentRequestRefusedError("malformed");
        if (Math.abs(now.getTime() / 1000 - header.timestamp) > CLOCK_SKEW_SECONDS) {
            throw new AgentRequestRefusedError("clock");
        }
        const server = await dataAccess.client.computeNode.findUnique({
            where: { id: header.serverId },
            select: {
                id: true,
                computeId: true,
                name: true,
                identityPublicKey: true,
                revokedAt: true,
                fencedAt: true,
                protocolVersion: true,
            },
        });
        if (!server?.identityPublicKey) throw new AgentRequestRefusedError("unknown");
        if (server.revokedAt || server.fencedAt) throw new AgentRequestRefusedError("revoked");
        const signed = { host: agentsHost(), serverId: server.id, method: request.method, target, body };
        const message = AgentIdentityUtils.requestMessage(signed, header.timestamp, header.nonce);
        if (!AgentIdentityUtils.verify(server.identityPublicKey, message, header.signature)) {
            throw new AgentRequestRefusedError("signature");
        }
        await this.recordOnce(server.id, "request", header.nonce, now);
        // Tells a live install from a stale one.
        await dataAccess.client.computeNode.update({ where: { id: server.id }, data: { lastSeenAt: now } });
        return {
            id: server.id,
            computeId: server.computeId,
            name: server.name,
            protocolVersion: server.protocolVersion,
        };
    }

    /** A session spends its challenge inside the transaction that records it, so it passes that transaction. */
    async recordOnce(
        serverId: string,
        scope: NonceScope,
        value: string,
        now: Date,
        client: Prisma.TransactionClient = dataAccess.client,
    ) {
        try {
            await client.agentRequestNonce.create({
                data: { serverId, nonce: `${scope}:${value}`, expiresAt: new Date(now.getTime() + NONCE_LIFETIME_MS) },
            });
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
                throw new AgentRequestRefusedError("replayed");
            }
            throw error;
        }
    }

    async sweepExpired(now = new Date()) {
        const { count } = await dataAccess.client.agentRequestNonce.deleteMany({ where: { expiresAt: { lt: now } } });
        return count;
    }
}

const agentRequestService = new AgentRequestService();
export default agentRequestService;
