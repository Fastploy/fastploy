import { setTimeout as delay } from "node:timers/promises";
import type { Prisma } from "@prisma/client";
import dataAccess from "../adapters/db.client";
import { ENDPOINT_WORK, signalNodeWork } from "../compute/node-work-signal.utils";
import netConfigService from "./net-config.service";
import proxyConfigService from "./proxy-config.service";

/** How long a rollout waits for every entrance to apply the new endpoints before it goes on without the late ones. */
const ACK_BOUND_MS = 10_000;
const POLL_MS = 200;
/**
 * Every other second the documents are made again: one that changed since the wait began, or went back to what an
 * entrance runs, is then recognised even while no entrance applies anything.
 */
const POLLS_PER_DOCUMENT = 10;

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

/** Each revision desired since the change; an applied one among them carries it. */
class Desired {
    private readonly net = new Set<string>();
    private readonly proxy = new Map<string, Set<string>>();

    /** What each entrance had applied when the documents were last made. */
    private readonly known = new Set<string>();

    async refresh(computeId: string, entrances: Entrance[]) {
        await Promise.all([
            entrances.some(({ capabilities }) => capabilities.includes("net")) ? this.addNet(computeId) : undefined,
            ...entrances
                .filter(({ capabilities }) => capabilities.includes("proxy"))
                .map((entrance) => this.addProxy(entrance)),
        ]);
        for (const entrance of entrances) for (const applied of this.behind(entrance)) this.known.add(applied);
    }

    private async addNet(computeId: string) {
        this.net.add((await netConfigService.desiredFor(computeId)).revision);
    }

    private async addProxy(entrance: Entrance) {
        const { revision } = await proxyConfigService.desiredFor(entrance);
        this.proxy.set(entrance.id, (this.proxy.get(entrance.id) ?? new Set()).add(revision));
    }

    /** What the entrance applied without the change; empty once it has the change in both documents. */
    behind({ id, capabilities, proxyAppliedRevision, netAppliedRevision }: Entrance): string[] {
        const proxy = this.proxy.get(id);
        const behind = [];
        if (proxy && !proxy.has(proxyAppliedRevision ?? "")) behind.push(`${id} proxy ${proxyAppliedRevision}`);
        if (capabilities.includes("net") && !this.net.has(netAppliedRevision ?? ""))
            behind.push(`${id} net ${netAppliedRevision}`);
        return behind;
    }

    /** One applied a revision not desired when the documents were last made: they changed meanwhile. */
    outdated(entrances: Entrance[]): boolean {
        return entrances.flatMap((entrance) => this.behind(entrance)).some((applied) => !this.known.has(applied));
    }
}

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
        const desired = new Desired();
        let waiting = await this.entrances({ computeId, status: "ACTIVE", lostAt: null });
        for (const { id } of waiting) signalNodeWork(id, ENDPOINT_WORK);
        for (let poll = 0; ; poll++) {
            if (poll % POLLS_PER_DOCUMENT === 0 || desired.outdated(waiting)) await desired.refresh(computeId, waiting);
            waiting = waiting.filter((entrance) => desired.behind(entrance).length > 0);
            if (waiting.length === 0 || Date.now() >= deadline) return waiting.map(({ name }) => name).sort();
            await delay(POLL_MS);
            waiting = await this.entrances({ id: { in: waiting.map(({ id }) => id) }, status: "ACTIVE", lostAt: null });
        }
    }

    /** Without waiting for them. */
    async tell(computeId: string): Promise<void> {
        for (const { id } of await this.entrances({ computeId, status: "ACTIVE", lostAt: null }))
            signalNodeWork(id, ENDPOINT_WORK);
    }

    private async entrances(where: Prisma.ComputeNodeWhereInput): Promise<Entrance[]> {
        const servers = await dataAccess.client.computeNode.findMany({ where, select: ENTRANCE });
        return servers.filter(({ capabilities }) => capabilities.includes("proxy") || capabilities.includes("net"));
    }
}

const endpointsPort = new EndpointsPort();
export default endpointsPort;
