import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { connect } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import { PRIVATE_NETWORK_PORT } from "@/shared/utils/private-network.utils";
import dataAccess from "../adapters/db.client";
import { databaseNow } from "../utils/database-now.utils";
import { eachApart } from "../utils/pass.utils";
import agentWorkService from "./agent-work.service";
import { isProbeable, parseAllowed } from "./reachability-address.utils";
import serverMeshService, { endpointsOf } from "./server-mesh.service";

/**
 * Probed only at the addresses Cloudflare saw the Server come from, never at one it reports. The Agent is told the
 * nonces first and reports only those, so spoofed datagrams cannot crowd them out. Each address is probed at most once
 * a minute, whatever asks, so the probe cannot be aimed at another host or port.
 */

const MAGIC = Buffer.from("FPPROBE1", "ascii");
const PROBE_EVERY_MS = 5 * 60_000;
/** A round not answered by then is a miss. */
const ANSWER_WITHIN_MS = 60_000;
const MISSES_TO_NAT = 3;
const CONNECT_TIMEOUT_MS = 3_000;
const CONCURRENCY = 8;

function sendDatagram(address: string, payload: Buffer) {
    return new Promise<void>((resolve, reject) => {
        const socket = createSocket("udp4");
        socket.once("error", (error) => {
            socket.close();
            reject(error);
        });
        socket.send(payload, PRIVATE_NETWORK_PORT, address, (error) => {
            socket.close();
            if (error) reject(error);
            else resolve();
        });
    });
}

function accepts(address: string, port: number) {
    return new Promise<boolean>((resolve) => {
        const socket = connect({ host: address, port, family: 4, timeout: CONNECT_TIMEOUT_MS });
        const done = (open: boolean) => {
            socket.destroy();
            resolve(open);
        };
        socket.once("connect", () => done(true));
        socket.once("timeout", () => done(false));
        socket.once("error", () => done(false));
    });
}

const allowed = () => parseAllowed(process.env.FP_REACHABILITY_ALLOW);

type ProbedServer = {
    id: string;
    computeId: string;
    observedPublicIpv4: string | null;
    /** One without `mesh.probe` reports every nonce, unannounced. */
    capabilities: string[];
    /** Put back when an open session did not take this round's nonces. */
    reachabilityCheckedAt: Date | null;
};

const roundSource = (at: Date) => `round:${at.toISOString()}`;
const addressOf = (endpoint: string | null) => endpoint?.split(":")[0] ?? null;

/** The one it has, else the lowest, so the endpoint stays put. */
function stableAddress(current: string | null, answered: string[]) {
    if (current && answered.includes(current)) return current;
    return [...answered].sort((x, y) => x.localeCompare(y, "en", { numeric: true }))[0] ?? null;
}

class ServerReachabilityService {
    announceWaitMs = 10_000;

    async sweep(at?: Date) {
        // PostgreSQL's clock: rounds are compared with when they were sent and when reports arrived, both its.
        const now = at ?? (await databaseNow());
        await this.judge(now);
        const due = await dataAccess.client.computeNode.findMany({
            where: {
                revokedAt: null,
                fencedAt: null,
                reachabilityRoundAt: null,
                OR: [
                    { reachabilityCheckedAt: null },
                    { reachabilityCheckedAt: { lt: new Date(now.getTime() - PROBE_EVERY_MS) } },
                ],
            },
            select: {
                id: true,
                computeId: true,
                observedPublicIpv4: true,
                capabilities: true,
                reachabilityCheckedAt: true,
            },
        });
        await mapConcurrent(due, CONCURRENCY, (server) =>
            this.probe(server, now).catch((error) =>
                console.error(`[Reachability] Server ${server.id} was not probed.`, error),
            ),
        );
    }

    async addressesOf(server: Pick<ProbedServer, "id" | "observedPublicIpv4">) {
        const session = await dataAccess.client.agentSession.findFirst({
            where: { serverId: server.id, closedAt: null },
            select: { address: true },
        });
        const candidates = [server.observedPublicIpv4, session?.address ?? null];
        const filter = allowed();
        const addresses = [
            ...new Set(candidates.filter((address): address is string => !!address && isProbeable(address, filter))),
        ];
        return { addresses, sessionOpen: session !== null };
    }

    /**
     * A Server with no such address answers nothing, as one behind NAT cannot be reached from outside anyway. Nor does
     * one whose address a connected Server shares, as behind one router: that one may be what answers.
     */
    async answersOutside(serverId: string): Promise<boolean> {
        const server = await dataAccess.client.computeNode.findUniqueOrThrow({
            where: { id: serverId },
            select: {
                observedPublicIpv4: true,
                agentSessions: { orderBy: { connectedAt: "desc" }, select: { address: true }, take: 1 },
            },
        });
        const filter = allowed();
        const addresses = [server.observedPublicIpv4, server.agentSessions[0]?.address ?? null].filter(
            (address): address is string => !!address && isProbeable(address, filter),
        );
        const own = await this.unshared(serverId, [...new Set(addresses)]);
        const answers = await Promise.all(own.flatMap((address) => [accepts(address, 80), accepts(address, 443)]));
        return answers.some(Boolean);
    }

    /** The addresses no other connected Server comes from. */
    private async unshared(serverId: string, addresses: string[]) {
        if (addresses.length === 0) return [];
        const neighbours = await dataAccess.client.agentSession.findMany({
            where: {
                serverId: { not: serverId },
                closedAt: null,
                OR: [{ address: { in: addresses } }, { server: { observedPublicIpv4: { in: addresses } } }],
            },
            select: { address: true, server: { select: { observedPublicIpv4: true } } },
        });
        const shared = new Set(neighbours.flatMap(({ address, server }) => [address, server.observedPublicIpv4]));
        return addresses.filter((address) => !shared.has(address));
    }

    /** With nothing to probe it is NAT at once; an address probed in the last minute waits. */
    async probe(server: ProbedServer, now: Date) {
        const { addresses, sessionOpen } = await this.addressesOf(server);
        if (addresses.length === 0) {
            await this.classify(server.id, [], now, true);
            return;
        }
        const claimed: string[] = [];
        for (const address of addresses) if (await this.claim(address, now)) claimed.push(address);
        if (claimed.length === 0) return;
        const datagrams = claimed.map((address) => ({ address, nonce: randomBytes(16) }));
        await dataAccess.client.serverReachabilityProbe.createMany({
            data: datagrams.map(({ address, nonce }) => ({
                nonce: nonce.toString("base64url"),
                address,
                serverId: server.id,
                sentAt: now,
            })),
        });
        await dataAccess.client.computeNode.update({
            where: { id: server.id },
            data: { reachabilityCheckedAt: now, reachabilityRoundAt: now },
        });
        // An older Agent (no `mesh.probe`) reports every nonce it reads: it is probed without the announcement.
        if (server.capabilities.includes("mesh.probe") && !(await this.announced(server.id, now))) {
            // A busy Agent proves nothing about the network: the round is not counted.
            if (sessionOpen) {
                await dataAccess.client.computeNode.update({
                    where: { id: server.id },
                    data: { reachabilityCheckedAt: server.reachabilityCheckedAt, reachabilityRoundAt: null },
                });
            }
            return;
        }
        for (const { address, nonce } of datagrams) await this.send(address, nonce);
    }

    private async announced(serverId: string, round: Date) {
        await agentWorkService.deliver(serverId);
        const deadline = Date.now() + this.announceWaitMs;
        for (;;) {
            const item = await dataAccess.client.agentWork.findFirst({
                where: { serverId, kind: "mesh.probe", source: roundSource(round) },
                select: { state: true },
            });
            if (item?.state === "SUCCEEDED") return true;
            if (Date.now() >= deadline) return false;
            await sleep(Math.min(250, this.announceWaitMs));
        }
    }

    private async send(address: string, nonce: Buffer) {
        await sendDatagram(address, Buffer.concat([MAGIC, nonce])).catch((error) =>
            console.warn(`[Reachability] The probe's datagram to ${address} was not sent.`, error),
        );
        const [tcp80, tcp443] = await Promise.all([accepts(address, 80), accepts(address, 443)]);
        await dataAccess.client.serverReachabilityProbe.updateMany({
            where: { nonce: nonce.toString("base64url") },
            data: { tcp80, tcp443 },
        });
    }

    /**
     * One statement, so two instances never both probe it. Apart from the rounds, so two Servers behind one address
     * keep their own nonces.
     */
    private async claim(address: string, now: Date) {
        const cutoff = new Date(now.getTime() - ANSWER_WITHIN_MS);
        const rows = await dataAccess.client.$queryRaw<{ address: string }[]>`
            INSERT INTO "ServerReachabilityAddress" ("address", "probedAt") VALUES (${address}, ${now})
            ON CONFLICT ("address") DO UPDATE SET "probedAt" = EXCLUDED."probedAt"
                WHERE "ServerReachabilityAddress"."probedAt" < ${cutoff}
            RETURNING "address"`;
        return rows.length === 1;
    }

    /** A nonce sent to another Server proves nothing about this one. */
    async recordAnswers(serverId: string, nonces: string[], at?: Date) {
        if (nonces.length === 0) return;
        const now = at ?? (await databaseNow());
        const answered = await dataAccess.client.serverReachabilityProbe.findMany({
            where: { serverId, nonce: { in: nonces } },
            select: { address: true },
        });
        if (answered.length === 0) return;
        await dataAccess.client.serverReachabilityProbe.updateMany({
            where: { serverId, nonce: { in: nonces }, answeredAt: null },
            data: { answeredAt: now },
        });
        await this.classify(
            serverId,
            answered.map(({ address }) => address),
            now,
            false,
        );
    }

    /** Counted once: the round is cleared in the same conditional update. */
    private async judge(now: Date) {
        const stale = await dataAccess.client.computeNode.findMany({
            where: { reachabilityRoundAt: { lt: new Date(now.getTime() - ANSWER_WITHIN_MS) } },
            select: {
                id: true,
                computeId: true,
                reachability: true,
                reachabilityMisses: true,
                reachabilityRoundAt: true,
                endpoints: true,
            },
        });
        await eachApart(
            stale,
            1,
            ({ id }) => `[Reachability] Server ${id}'s round was not judged.`,
            async (server) => {
                const misses = server.reachabilityMisses + 1;
                const demote = server.reachability !== "PUBLIC" || misses >= MISSES_TO_NAT;
                const changes = demote
                    ? { reachability: "NAT", endpoints: { ...endpointsOf(server.endpoints), public: null } }
                    : {};
                const judged = await dataAccess.client.computeNode.updateMany({
                    where: { id: server.id, reachabilityRoundAt: server.reachabilityRoundAt },
                    data: { reachabilityMisses: misses, reachabilityRoundAt: null, ...changes },
                });
                if (judged.count === 1 && demote && server.reachability !== "NAT") {
                    await serverMeshService.replan(server.computeId, now);
                }
            },
        );
    }

    private async classify(serverId: string, answered: string[], now: Date, nothingToProbe: boolean) {
        const server = await dataAccess.client.computeNode.findUniqueOrThrow({
            where: { id: serverId },
            select: { computeId: true, reachability: true, endpoints: true },
        });
        const endpoints = endpointsOf(server.endpoints);
        const address = stableAddress(addressOf(endpoints.public), answered);
        const reachability = address ? "PUBLIC" : "NAT";
        const endpoint = address ? `${address}:${PRIVATE_NETWORK_PORT}` : null;
        await dataAccess.client.computeNode.update({
            where: { id: serverId },
            data: {
                reachability,
                endpoints: { ...endpoints, public: endpoint },
                ...(nothingToProbe ? { reachabilityCheckedAt: now } : {}),
                reachabilityMisses: 0,
                reachabilityRoundAt: null,
            },
        });
        if (server.reachability !== reachability || endpoints.public !== endpoint) {
            await serverMeshService.replan(server.computeId, now);
        }
    }
}

const serverReachabilityService = new ServerReachabilityService();
export default serverReachabilityService;
