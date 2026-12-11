import { isIP } from "node:net";
import type { Prisma } from "@prisma/client";
import { type AGENT_KEPT_DOCUMENTS, type AgentHello, agentHelloZodModel } from "@/shared/agent-protocol/v1/hello";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import { serverConnectedSignal } from "../signals/server-connected.signal";
import { databaseNow } from "../utils/database-now.utils";
import { liveChanges } from "../utils/live-changes.utils";
import { assertKeyRateLimit } from "../utils/registration-rate-limit.utils";
import { AgentIdentityUtils } from "./agent-identity.utils";
import agentRequestService, { AgentRequestRefusedError } from "./agent-request.service";
import { AgentSessionUtils } from "./agent-session.utils";
import computeStatusService from "./compute-status.service";
import { gatewayKey } from "./gateway-key.utils";
import { privateGatewayUrl } from "./gateway-url.utils";
import securityPolicyService from "./security-policy.service";
import serverBundleService from "./server-bundle.service";
import serverMeshService from "./server-mesh.service";

/** A gateway renews its live sessions every 20 seconds; one not renewed for this long lost its gateway. */
const LOST_AFTER_MS = 90_000;
/** Closed sessions are kept this long, for an operator to read. */
const KEEP_CLOSED_MS = 7 * 24 * 3_600_000;
/** Sessions one Server may open a minute: an Agent waits at least a second between tries. */
const SESSIONS_PER_SERVER_PER_MINUTE = 30;
const CLOSE_TIMEOUT_MS = 1_000;
/** A Server's last contact (`lastSeenAt`) is renewed from its session's reports at most this often. */
const CONTACT_EVERY_MS = 60_000;
/** A session lost this recently may still be live on its gateway, which could not report while it was lost. */
const RECENTLY_LOST_MS = 10 * 60_000;

export type OpenSession = {
    sessionId: string;
    gateway: string;
    gatewayUrl: string;
    serverId: string;
    challenge: string;
    hello: string;
    signature: string;
    address: string | null;
};

type CloseReason = "replaced" | "revoked" | "fenced" | "removed" | "disconnected" | "lost";

/** The reason is for tests and logs only. */
export class AgentSessionRefusedError extends Error {
    constructor(readonly reason: "challenge" | "gateway" | "unknown" | "signature" | "hello" | "replayed") {
        super("The session is refused.");
        this.name = AgentSessionRefusedError.name;
    }
}

/** Only the holder of the Server's identity key is told why. */
export class AgentSessionRefusal extends Error {
    constructor(readonly refused: "revoked" | "fenced" | "protocol") {
        super(`The session is refused: ${refused}.`);
        this.name = AgentSessionRefusal.name;
    }
}

function parseHello(bytes: Uint8Array): AgentHello | undefined {
    try {
        const parsed = agentHelloZodModel.safeParse(
            JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
        );
        return parsed.success ? parsed.data : undefined;
    } catch {
        return undefined;
    }
}

type GatewaySession = { id: string; gatewayInstance: string; gatewayUrl: string };

/**
 * The gateway's instance goes along, so a gateway sharing the URL by mistake refuses it (409). No redirect is followed:
 * the request carries the gateway key.
 */
async function closeOnGateway(session: GatewaySession, serverId: string, only?: string) {
    const base = privateGatewayUrl(session.gatewayUrl);
    const key = gatewayKey();
    if (!base || !key) throw new Error(`The gateway at ${session.gatewayUrl} cannot be reached with the gateway key.`);
    const query = new URLSearchParams({ ...(only ? { session: only } : {}), gateway: session.gatewayInstance });
    const response = await fetch(`${base}/server/${serverId}/session?${query}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${key}` },
        redirect: "error",
        signal: AbortSignal.timeout(CLOSE_TIMEOUT_MS),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`The gateway at ${session.gatewayUrl} answered ${response.status}.`);
}

/**
 * Forgotten when a hello names other capabilities: a revision refused for a missing capability is sent again, and so is
 * one an older Agent kept on disk that the new one may not read.
 */
const FORGET_APPLIED_DOCUMENTS = {
    securityAppliedRevision: null,
    meshAppliedRevision: null,
    workloadsAppliedRevision: null,
    netAppliedRevision: null,
    proxyAppliedRevision: null,
    storageAppliedRevision: null,
} satisfies Prisma.ComputeNodeUpdateInput;

const APPLIED_REVISION = {
    "security.desired": "securityAppliedRevision",
    "mesh.config": "meshAppliedRevision",
    "workloads.desired": "workloadsAppliedRevision",
    "net.config": "netAppliedRevision",
    "proxy.config": "proxyAppliedRevision",
    "storage.credentials": "storageAppliedRevision",
} as const satisfies Record<(typeof AGENT_KEPT_DOCUMENTS)[number], keyof typeof FORGET_APPLIED_DOCUMENTS>;

/**
 * What a document the Server lost counts as applied at: no revision a document has, so even an empty one is sent again,
 * which a Server that never applied any does not get.
 */
const LOST_REVISION = "lost";

const sameCapabilities = (recorded: string[], named: string[]) =>
    recorded.length === named.length && named.every((capability) => recorded.includes(capability));

class AgentSessionService {
    /**
     * Nothing is written before the challenge, the Server and the hello's signature verify. The welcome names the
     * sessions it replaced, so the gateway never lets one of them go live after this one.
     */
    async open(request: OpenSession, at?: Date) {
        const now = at ?? (await databaseNow());
        const { hello, random, computeId } = await this.verify(request, now);
        const { protocol, older } = await this.record(request, hello, random, now);
        for (const session of older) {
            CatchUtils.detach(
                closeOnGateway(session, request.serverId, session.id),
                `Closing session ${session.id} replaced by ${request.sessionId} on its gateway failed`,
            );
        }
        liveChanges.publish({ topic: "compute", id: computeId });
        await computeStatusService.refresh(computeId, now);
        await serverConnectedSignal.publish({ serverId: request.serverId });
        try {
            await serverMeshService.recordFacts(request.serverId, hello.facts);
        } catch (error) {
            console.error("[Mesh] The hello's mesh facts were not recorded.", error);
        }
        const desired = await this.desired(request.serverId);
        return {
            welcome: { protocol, sessionId: request.sessionId, desired },
            replaced: older.map(({ id }) => id),
        };
    }

    /**
     * A session lost in the last ten minutes may still be live on its gateway, so it is closed there too. A gateway
     * that missed the close closes it at its next report.
     */
    async closeServer(serverId: string, reason: "revoked" | "fenced" | "removed", at?: Date) {
        const now = at ?? (await databaseNow());
        const sessions = await dataAccess.client.agentSession.findMany({
            where: { serverId, ...openOrRecentlyLost(now) },
            select: { id: true, gatewayInstance: true, gatewayUrl: true, closedAt: true },
        });
        if (sessions.length === 0) return;
        await dataAccess.client.agentSession.updateMany({
            where: { id: { in: sessions.map(({ id }) => id) } },
            data: { closedAt: now, closeReason: reason },
        });
        const gateways = new Map(sessions.map((session) => [session.gatewayInstance, session]));
        const closing = await Promise.allSettled(
            [...gateways.values()].map((gateway) => closeOnGateway(gateway, serverId)),
        );
        closing.forEach((result, index) => {
            // A lost session's gateway may be gone or restarted under another instance; only an open one must answer.
            const open = [...gateways.values()][index]?.closedAt === null;
            if (result.status === "rejected" && open) {
                console.warn("[Agent sessions] A gateway kept a session open.", result.reason);
            }
        });
    }

    /** So none stays live on its gateway once its rows are gone. */
    async closeCompute(computeId: string) {
        const now = await databaseNow();
        const servers = await dataAccess.client.agentSession.findMany({
            where: { server: { computeId }, ...openOrRecentlyLost(now) },
            select: { serverId: true },
            distinct: ["serverId"],
        });
        // A few at a time: each asks its gateways, for up to a second, and writes to PostgreSQL.
        await mapConcurrent(servers, 4, ({ serverId }) => this.closeServer(serverId, "removed", now));
    }

    /**
     * Only the sweep closes a session as lost, so one gateway's report never judges another's. Times are PostgreSQL's,
     * so the API's and the worker's clocks never disagree about a session.
     */
    async report(gateway: string, live: string[], ended: string[], at?: Date) {
        const now = at ?? (await databaseNow());
        if (ended.length > 0) {
            await dataAccess.client.agentSession.updateMany({
                where: { id: { in: ended }, gatewayInstance: gateway, closedAt: null },
                data: { closedAt: now, closeReason: "disconnected" satisfies CloseReason },
            });
        }
        if (live.length === 0) return { closed: [] };
        const renewed = await dataAccess.client.agentSession.updateManyAndReturn({
            where: {
                id: { in: live },
                gatewayInstance: gateway,
                closedAt: null,
                server: { revokedAt: null, fencedAt: null },
            },
            data: { renewedAt: now },
            select: { id: true, serverId: true },
        });
        const renewedIds = new Set(renewed.map(({ id }) => id));
        const notRenewed = live.filter((id) => !renewedIds.has(id));
        await closeRefused(gateway, notRenewed, now);
        const reopened = await reopenLost(gateway, notRenewed, now);
        const open = [...renewed, ...reopened];
        // Once a minute is enough.
        await dataAccess.client.computeNode.updateMany({
            where: {
                id: { in: open.map(({ serverId }) => serverId) },
                OR: [{ lastSeenAt: null }, { lastSeenAt: { lt: new Date(now.getTime() - CONTACT_EVERY_MS) } }],
            },
            data: { lastSeenAt: now },
        });
        const stillOpen = new Set(open.map(({ id }) => id));
        return { closed: live.filter((id) => !stillOpen.has(id)) };
    }

    /** The rest of the facts arrive again in each hello. */
    async recordFacts(serverId: string, facts: Pick<AgentHello["facts"], "arch" | "mesh" | "addresses">) {
        await dataAccess.client.computeNode.update({ where: { id: serverId }, data: { architecture: facts.arch } });
        await serverMeshService.recordFacts(serverId, facts);
    }

    /** Runs every minute, so a session is closed as lost at most two and a half minutes after its last renewal. */
    async sweep(at?: Date) {
        const now = at ?? (await databaseNow());
        await dataAccess.client.agentSession.updateMany({
            where: { closedAt: null, renewedAt: { lt: new Date(now.getTime() - LOST_AFTER_MS) } },
            data: { closedAt: now, closeReason: "lost" satisfies CloseReason },
        });
        await dataAccess.client.agentSession.deleteMany({
            where: { closedAt: { lt: new Date(now.getTime() - KEEP_CLOSED_MS) } },
        });
    }

    private async verify(request: OpenSession, now: Date) {
        const key = gatewayKey();
        const random = key && AgentSessionUtils.challengeRandom(key, request.challenge, now);
        if (!random) throw new AgentSessionRefusedError("challenge");
        if (!privateGatewayUrl(request.gatewayUrl)) throw new AgentSessionRefusedError("gateway");
        const helloBytes = AgentSessionUtils.helloBytes(request.hello);
        const server = await dataAccess.client.computeNode.findUnique({
            where: { id: request.serverId },
            select: { computeId: true, generation: true, identityPublicKey: true, sealingPublicKey: true },
        });
        if (!helloBytes || server?.generation !== 2 || !server.identityPublicKey) {
            throw new AgentSessionRefusedError("unknown");
        }
        const message = AgentIdentityUtils.sessionMessage(request.challenge, request.serverId, helloBytes);
        if (!AgentIdentityUtils.verify(server.identityPublicKey, message, request.signature)) {
            throw new AgentSessionRefusedError("signature");
        }
        const hello = parseHello(helloBytes);
        if (!hello || !sameServer(hello, request.serverId, server)) throw new AgentSessionRefusedError("hello");
        // A replayed upgrade is refused before it is counted, so a captured one cannot spend the Server's limit. The
        // partial unique index refuses the same challenge under another Server's signature.
        const spent = await dataAccess.client.agentRequestNonce.findUnique({
            where: { serverId_nonce: { serverId: request.serverId, nonce: `challenge:${random}` } },
            select: { serverId: true },
        });
        if (spent) throw new AgentSessionRefusedError("replayed");
        await assertKeyRateLimit(`agent-session:${request.serverId}`, SESSIONS_PER_SERVER_PER_MINUTE);
        return { hello, random, computeId: server.computeId };
    }

    private async desired(serverId: string) {
        const [security, mesh, bundleVersion] = await Promise.all([
            securityPolicyService.desiredStateFor(serverId),
            serverMeshService.desiredFor(serverId),
            serverBundleService.desiredVersion(),
        ]);
        return { securityRevision: security?.revision ?? null, meshRevision: mesh?.revision ?? null, bundleVersion };
    }

    /** A refusal commits the spent challenge before it is thrown, so a replay of it is refused as replayed. */
    private async record(request: OpenSession, hello: AgentHello, random: string, now: Date) {
        const recorded = await dataAccess.client.$transaction(async (transaction) => {
            const [server] = await transaction.$queryRaw<
                {
                    revokedAt: Date | null;
                    fencedAt: Date | null;
                    bundleVersion: string | null;
                    capabilities: string[];
                }[]
            >`
                SELECT "revokedAt", "fencedAt", "bundleVersion", capabilities FROM "ComputeNode" WHERE id = ${request.serverId} FOR UPDATE`;
            // A Server deleted since verify has nothing to spend its challenge against.
            if (!server) return { refused: "revoked" as const };
            await spendChallenge(transaction, request.serverId, random, now);
            // Fenced first, since fencing also revokes.
            if (server.fencedAt) return { refused: "fenced" as const };
            if (server.revokedAt) return { refused: "revoked" as const };
            const protocol = AgentSessionUtils.agreedProtocol(hello);
            if (protocol === undefined) return { refused: "protocol" as const };
            // A recently lost session's gateway may still hold it while it could not report.
            const older = await transaction.agentSession.updateManyAndReturn({
                where: { serverId: request.serverId, ...openOrRecentlyLost(now) },
                data: { closedAt: now, closeReason: "replaced" satisfies CloseReason },
                select: { id: true, gatewayInstance: true, gatewayUrl: true },
            });
            const reported = { capabilities: hello.capabilities, agentVersion: hello.agent.version };
            await transaction.agentSession.create({
                data: {
                    id: request.sessionId,
                    serverId: request.serverId,
                    gatewayInstance: request.gateway,
                    gatewayUrl: request.gatewayUrl,
                    address: isIP(request.address ?? "") ? request.address : null,
                    protocol,
                    ...reported,
                    connectedAt: now,
                    renewedAt: now,
                },
            });
            await transaction.computeNode.update({
                where: { id: request.serverId },
                data: {
                    lastSeenAt: now,
                    protocolVersion: protocol,
                    bundleVersion: hello.agent.bundle,
                    // Forgetting the SHA-256 sends the Server the desired bundle again.
                    ...(hello.agent.bundle === server.bundleVersion ? {} : { bundleSha256: null }),
                    ...(sameCapabilities(server.capabilities, hello.capabilities) ? {} : FORGET_APPLIED_DOCUMENTS),
                    ...Object.fromEntries(hello.lostDocuments.map((kind) => [APPLIED_REVISION[kind], LOST_REVISION])),
                    ...reported,
                    cpuMillis: hello.facts.cpus * 1000,
                    memoryBytes: BigInt(hello.facts.memoryBytes),
                    osVersion: `${hello.facts.os.id} ${hello.facts.os.version}`,
                    kernelVersion: hello.facts.os.kernel,
                    containerdVersion: hello.facts.runtime?.containerdVersion ?? null,
                },
            });
            return { protocol, older };
        });
        if (recorded.refused) throw new AgentSessionRefusal(recorded.refused);
        return { protocol: recorded.protocol, older: recorded.older };
    }
}

function sameServer(
    hello: AgentHello,
    serverId: string,
    server: { identityPublicKey: string | null; sealingPublicKey: string | null },
) {
    const keys = hello.server;
    return (
        keys.id === serverId &&
        keys.identityKey === server.identityPublicKey &&
        keys.sealingKey === server.sealingPublicKey
    );
}

/** Once across every API instance, so a replay inside the challenge's 60 seconds fails on any instance. */
async function spendChallenge(transaction: Prisma.TransactionClient, serverId: string, random: string, now: Date) {
    try {
        await agentRequestService.recordOnce(serverId, "challenge", random, now, transaction);
    } catch (error) {
        if (error instanceof AgentRequestRefusedError) throw new AgentSessionRefusedError("replayed");
        throw error;
    }
}

const agentSessionService = new AgentSessionService();
export default agentSessionService;

function openOrRecentlyLost(now: Date) {
    const lostSince = new Date(now.getTime() - RECENTLY_LOST_MS);
    return { OR: [{ closedAt: null }, { closeReason: "lost" satisfies CloseReason, closedAt: { gte: lostSince } }] };
}

/** A revocation that stopped before closing them leaves them open; their history then says why they ended. */
async function closeRefused(gateway: string, ids: string[], now: Date) {
    if (ids.length === 0) return;
    const open = { id: { in: ids }, gatewayInstance: gateway, closedAt: null };
    await dataAccess.client.agentSession.updateMany({
        where: { ...open, server: { fencedAt: { not: null } } },
        data: { closedAt: now, closeReason: "fenced" satisfies CloseReason },
    });
    await dataAccess.client.agentSession.updateMany({
        where: { ...open, server: { revokedAt: { not: null } } },
        data: { closedAt: now, closeReason: "revoked" satisfies CloseReason },
    });
}

/** Under the Servers' row locks, which an open takes too. */
async function reopenLost(gateway: string, ids: string[], now: Date) {
    if (ids.length === 0) return [];
    // A timestamp without a zone, as Prisma stores them: UTC.
    const renewedAt = now.toISOString();
    return dataAccess.client.$transaction(async (transaction) => {
        await transaction.$queryRaw`
            SELECT n.id FROM "ComputeNode" n
            WHERE n.id IN (SELECT s."serverId" FROM "AgentSession" s WHERE s.id = ANY(${ids}::text[])
                AND s."gatewayInstance" = ${gateway} AND s."closeReason" = 'lost')
            ORDER BY n.id FOR UPDATE`;
        return transaction.$queryRaw<{ id: string; serverId: string }[]>`
            UPDATE "AgentSession" s SET "closedAt" = NULL, "closeReason" = NULL, "renewedAt" = ${renewedAt}::timestamp
            WHERE s.id = ANY(${ids}::text[]) AND s."gatewayInstance" = ${gateway} AND s."closeReason" = 'lost'
                AND EXISTS (SELECT 1 FROM "ComputeNode" n
                    WHERE n.id = s."serverId" AND n."revokedAt" IS NULL AND n."fencedAt" IS NULL)
                AND NOT EXISTS (SELECT 1 FROM "AgentSession" o WHERE o."serverId" = s."serverId" AND o."closedAt" IS NULL)
            RETURNING s.id AS id, s."serverId" AS "serverId"`;
    });
}
