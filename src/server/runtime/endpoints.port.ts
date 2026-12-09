import { setTimeout as delay } from "node:timers/promises";
import type { Prisma } from "@prisma/client";
import dataAccess from "../adapters/db.client";
import { signalNodeWork } from "../compute/node-work-signal.utils";
import netConfigService from "./net-config.service";
import proxyConfigService from "./proxy-config.service";

/** How long a rollout waits for every entrance to apply the new endpoints before it goes on without the late ones. */
const ACK_BOUND_MS = 10_000;
const POLL_MS = 200;

const ENTRANCE = {
    id: true,
    name: true,
    computeId: true,
    capabilities: true,
    sealingPublicKey: true,
    roles: true,
    entranceAddress: true,
    entranceLeftAt: true,
    proxyAppliedRevision: true,
    netAppliedRevision: true,
} satisfies Prisma.ComputeNodeSelect;
type Entrance = Prisma.ComputeNodeGetPayload<{ select: typeof ENTRANCE }>;

/** An applied revision among them carries the change. */
type Seen = { proxy: Map<string, Set<string>>; net: Set<string> };

const remember = (seen: Map<string, Set<string>>, id: string, revision: string) =>
    seen.set(id, (seen.get(id) ?? new Set()).add(revision));

/**
 * Only ACTIVE Servers count: one OFFLINE or declared lost is out of the Compute's DNS. A late entrance keeps routing to
 * the old Replicas until it applies the revision; once they stop, its proxy's passive check takes them out and an
 * idempotent request is retried on another target.
 */
class EndpointsPort {
    /** A test may shorten it. */
    boundMs = ACK_BOUND_MS;

    /** Answers the names of those that did not apply in time. */
    async changed(computeId: string): Promise<string[]> {
        const deadline = Date.now() + this.boundMs;
        const seen: Seen = { proxy: new Map(), net: new Set() };
        let waiting = await this.entrances({ computeId, status: "ACTIVE", lostAt: null });
        for (const { id } of waiting) signalNodeWork(id);
        for (;;) {
            waiting = await this.unapplied(computeId, waiting, seen);
            if (waiting.length === 0 || Date.now() >= deadline) return waiting.map(({ name }) => name).sort();
            await delay(POLL_MS);
            waiting = await this.entrances({ id: { in: waiting.map(({ id }) => id) }, status: "ACTIVE", lostAt: null });
        }
    }

    private async entrances(where: Prisma.ComputeNodeWhereInput): Promise<Entrance[]> {
        const servers = await dataAccess.client.computeNode.findMany({ where, select: ENTRANCE });
        return servers.filter(({ capabilities }) => capabilities.includes("proxy") || capabilities.includes("net"));
    }

    private async unapplied(computeId: string, servers: Entrance[], seen: Seen) {
        if (servers.some(({ capabilities }) => capabilities.includes("net")))
            seen.net.add((await netConfigService.desiredFor(computeId)).revision);
        const late: Entrance[] = [];
        for (const server of servers) {
            if (await this.proxyLate(server, seen)) late.push(server);
            else if (server.capabilities.includes("net") && !seen.net.has(server.netAppliedRevision ?? ""))
                late.push(server);
        }
        return late;
    }

    private async proxyLate(server: Entrance, seen: Seen) {
        if (!server.capabilities.includes("proxy")) return false;
        const desired = await proxyConfigService.desiredFor(server);
        if (!desired) return false;
        remember(seen.proxy, server.id, desired.revision);
        return !seen.proxy.get(server.id)?.has(server.proxyAppliedRevision ?? "");
    }
}

const endpointsPort = new EndpointsPort();
export default endpointsPort;
