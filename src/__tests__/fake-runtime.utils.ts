import type { FakeServer } from "@/__tests__/fake-agent.utils";
import agentWorkService from "@/server/compute/agent-work.service";
import { type AgentContainerStatus, workloadsDesiredZodModel } from "@/shared/agent-protocol/v1/runtime";

type DesiredReplica = ReturnType<typeof workloadsDesiredZodModel.parse>["replicas"][number];

/** No two Replicas share one, as on a Compute. */
const addresses = new Map<string, string>();
function addressOf(replicaId: string) {
    const known = addresses.get(replicaId);
    if (known) return known;
    const address = `10.42.${Math.floor(addresses.size / 250)}.${(addresses.size % 250) + 2}`;
    addresses.set(replicaId, address);
    return address;
}

/** A container that started and passed its checks a minute ago, or one that stopped as its document says. */
function healthyContainer(replica: DesiredReplica): AgentContainerStatus {
    const runs = replica.state !== "STOP";
    const minuteAgo = new Date(Date.now() - 60_000).toISOString();
    return {
        id: replica.id,
        app: replica.app,
        environment: replica.environment,
        phase: runs ? "RUNNING" : "STOPPED",
        ready: runs,
        restarts: 0,
        crashes: 0,
        startedAt: runs ? minuteAgo : null,
        readySince: runs ? minuteAgo : null,
        lastExit: null,
        message: null,
        ports: [3000],
        address: runs ? addressOf(replica.id) : null,
    };
}

/** The workloads document the Agent last took. */
export function workloadsOf(server: FakeServer) {
    const document = server.latest("workloads.desired");
    return document && { ...workloadsDesiredZodModel.parse(document.payload), revision: document.revision };
}

/** Each Agent takes its pending work, runs its document's Replicas healthy and reports them. */
export async function agentsRunTheirDocuments(servers: readonly FakeServer[]) {
    for (const server of servers.filter(({ reachable }) => reachable)) {
        await agentWorkService.deliver(server.id);
        const document = workloadsOf(server);
        if (!document) continue;
        server.journal.revision = document.revision;
        const named = new Set(document.replicas.map(({ id }) => id));
        const gone = [...server.journal.containers.keys()].filter((id) => !named.has(id));
        const sent = await server.report(
            server.journal.events([
                ...document.replicas.map((replica) => ({ replica: replica.id, container: healthyContainer(replica) })),
                ...gone.map((replica) => ({ replica, container: null })),
            ]),
        );
        if (sent.status === 409) await server.report(server.journal.snapshot());
        await server.report(server.journal.heartbeat());
    }
}
