import type { Prisma } from "@prisma/client";
import dataAccess from "../adapters/db.client";
import cloudflareDomainService from "../domains/cloudflare-domain.service";
import generatedDomainService from "../domains/generated-domain.service";
import { withLease } from "../utils/lease.utils";
import { liveChanges } from "../utils/live-changes.utils";
import { addressesOf, chooseEntrances, DNS_FORGET_MS, type EntranceCandidate, outOfDns } from "./entrance.utils";
import { signalNodeWork } from "./node-work-signal.utils";
import { serverConnected } from "./server-connection.utils";

const CANDIDATE = {
    id: true,
    name: true,
    roles: true,
    status: true,
    schedulable: true,
    capabilities: true,
    revokedAt: true,
    fencedAt: true,
    lostAt: true,
    proxyAppliedRevision: true,
    entranceAddress: true,
    entranceLeftAt: true,
    agentSessions: { where: { closedAt: null }, select: { id: true }, take: 1 },
    eventCursor: { select: { heartbeatAt: true } },
    // The latest round that tried TCP: one sent to two addresses at once counts by the one that answered.
    reachabilityProbes: {
        where: { tcp80: { not: null }, tcp443: { not: null } },
        orderBy: [
            { sentAt: "desc" as const },
            { tcp443: "desc" as const },
            { tcp80: "desc" as const },
            { address: "asc" as const },
        ],
        select: { address: true, tcp80: true, tcp443: true },
        take: 1,
    },
} satisfies Prisma.ComputeNodeSelect;

type CandidateRow = Prisma.ComputeNodeGetPayload<{ select: typeof CANDIDATE }>;

function readCandidates(computeId: string) {
    return dataAccess.client.computeNode.findMany({ where: { computeId }, select: CANDIDATE });
}

function candidate(row: CandidateRow, now: Date): EntranceCandidate {
    const [probe] = row.reachabilityProbes;
    const sessionOpen = row.agentSessions.length > 0;
    return {
        id: row.id,
        roles: row.roles,
        status: row.status,
        schedulable: row.schedulable,
        // A Server declared lost stays out of DNS until it is back.
        connected:
            !row.revokedAt &&
            !row.fencedAt &&
            !row.lostAt &&
            serverConnected({ sessionOpen, heartbeatAt: row.eventCursor?.heartbeatAt }, now),
        proxyApplied: row.capabilities.includes("proxy") && row.proxyAppliedRevision !== null,
        probe: probe ? { address: probe.address, tcp80: !!probe.tcp80, tcp443: !!probe.tcp443 } : null,
    };
}

const sameList = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((value, index) => value === b[index]);

/**
 * Each record is DNS-only with a 60-second TTL. A Server DNS stops listing is marked as leaving until resolvers forgot
 * it (`DNS_FORGET_MS`); only then does its proxy drain, its restart start or its cleanup run.
 */
class EntranceService {
    /** One at a time per Compute, in every Fastploy process. */
    async publish(computeId: string, now = new Date()): Promise<void> {
        await withLease(`fastploy:entrances:${computeId}`, () => this.publishHeld(computeId, now));
    }

    private async publishHeld(computeId: string, now: Date) {
        const compute = await dataAccess.client.compute.findUnique({
            where: { id: computeId },
            select: { generation: true, status: true, entranceAddresses: true, entranceDnsPending: true },
        });
        if (!compute || compute.generation !== 2 || compute.status === "DECOMMISSIONING") return;
        const rows = await readCandidates(computeId);
        const entrances = chooseEntrances(rows.map((row) => candidate(row, now)));
        // Never an empty list: when every Server fails at once (an outage of the control plane, a probe that cannot get
        // out), DNS keeps the Servers it lists rather than sending visitors nowhere.
        if (entrances.length === 0) return;
        const addresses = addressesOf(entrances);
        if (compute.entranceDnsPending || !sameList(addresses, compute.entranceAddresses)) {
            await this.writeDns(computeId, addresses);
        }
        const listed = new Map(entrances.map(({ id, address }) => [id, address]));
        const changes = rows.filter((row) => (listed.get(row.id) ?? null) !== row.entranceAddress);
        for (const row of changes) {
            const address = listed.get(row.id) ?? null;
            await dataAccess.client.computeNode.update({
                where: { id: row.id },
                data: { entranceAddress: address, entranceLeftAt: address === null ? now : null },
            });
            if (address === null) console.info(`[Entrances] DNS no longer lists ${row.name}.`);
        }
        if (changes.length > 0) liveChanges.publish({ topic: "compute", id: computeId });
    }

    /**
     * A failed write to the platform zone stays pending for the next publish to retry; a customer zone's failure shows
     * as its Domain's status message.
     */
    private async writeDns(computeId: string, addresses: string[]) {
        await dataAccess.client.compute.update({
            where: { id: computeId },
            data: { entranceAddresses: addresses, entranceDnsPending: true },
        });
        await generatedDomainService.republishCompute(computeId, addresses);
        await dataAccess.client.compute.update({ where: { id: computeId }, data: { entranceDnsPending: false } });
        await cloudflareDomainService.syncCompute(computeId);
    }

    async reconcile(now = new Date()): Promise<void> {
        const computes = await dataAccess.client.compute.findMany({
            where: { generation: 2, status: { not: "DECOMMISSIONING" } },
            select: { id: true },
        });
        for (const { id } of computes) {
            await this.publish(id, now).catch((error) =>
                console.error(`[Entrances] The entrances of Compute ${id} were not published.`, error),
            );
        }
        const forgotten = await dataAccess.client.computeNode.findMany({
            where: { entranceAddress: null, entranceLeftAt: { lte: new Date(now.getTime() - DNS_FORGET_MS) } },
            select: { id: true },
        });
        if (forgotten.length === 0) return;
        await dataAccess.client.computeNode.updateMany({
            where: { id: { in: forgotten.map(({ id }) => id) } },
            data: { entranceLeftAt: null },
        });
        for (const { id } of forgotten) signalNodeWork(id);
    }

    /** Also when DNS lists no other entrance: it keeps the Server, so there is nothing to wait for. */
    async mayLeave(serverId: string, now = new Date()): Promise<boolean> {
        const server = await dataAccess.client.computeNode.findUniqueOrThrow({
            where: { id: serverId },
            select: { entranceAddress: true, entranceLeftAt: true, compute: { select: { entranceAddresses: true } } },
        });
        const { entranceAddress } = server;
        if (entranceAddress !== null && server.compute.entranceAddresses.every((other) => other === entranceAddress))
            return true;
        return outOfDns(server, now);
    }
}

const entranceService = new EntranceService();
export default entranceService;
