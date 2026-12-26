import type { PrismaClient } from "@prisma/client";
import type { FakeServer } from "@/__tests__/fake-agent.utils";
import agentWorkService from "@/server/compute/agent-work.service";
import rolloutService from "@/server/runtime/rollout.service";
import type { StorageReport } from "@/server/runtime/volume.utils";
import type { AgentWorkItem } from "@/shared/agent-protocol/v1/index";
import { type AgentContainerStatus, workloadsDesiredZodModel } from "@/shared/agent-protocol/v1/runtime";

export type Work = { id: string; kind: string; payload: unknown };
type DesiredReplica = ReturnType<typeof workloadsDesiredZodModel.parse>["replicas"][number];
type Behaviour = (replica: DesiredReplica) => Partial<AgentContainerStatus>;

export const GIB = 1024 ** 3;

/** A storage report of a 100 GiB volume filesystem holding these 1 GiB images. */
export function storageReport(images: string[], freeBytes = 100 * GIB): StorageReport {
    return {
        collectedAt: new Date().toISOString(),
        filesystem: {
            kind: "loop",
            device: "/dev/loop0",
            sizeBytes: 100 * GIB,
            usedBytes: 100 * GIB - freeBytes,
            freeBytes,
            reflink: true,
            directIo: true,
        },
        error: null,
        volumes: images.map((id) => ({ id, sizeBytes: GIB, allocatedBytes: GIB, snapshots: 0, mounted: false })),
        orphans: [],
        returned: [],
    } as StorageReport;
}

const asAsked: Behaviour = () => ({});

/** A database on a FakeAgent's Server, whose Agent does what each of its documents and work items asks. */
export function databaseOnAgent(db: () => PrismaClient) {
    /** The Agent applies its documents and reports each container as they ask: running and ready, or stopped. */
    async function agentApplies(server: FakeServer, behaviour = asAsked) {
        await agentWorkService.deliver(server.id);
        const document = server.latest("workloads.desired");
        if (!document) return [];
        const { replicas } = workloadsDesiredZodModel.parse(document.payload);
        server.journal.revision = document.revision;
        const ago = new Date(Date.now() - 60_000).toISOString();
        const changes = replicas.map((replica) => ({
            replica: replica.id,
            container: {
                id: replica.id,
                app: replica.app,
                environment: replica.environment,
                phase: replica.state === "RUN" ? "RUNNING" : "STOPPED",
                ready: replica.state === "RUN",
                restarts: 0,
                crashes: 0,
                startedAt: ago,
                readySince: ago,
                lastExit: null,
                message: null,
                ports: [5432],
                address: "10.42.0.9",
                ...(replica.state === "RUN" ? behaviour(replica) : {}),
            } satisfies AgentContainerStatus,
        }));
        const sent = await server.report(server.journal.events(changes));
        if (sent.status === 409) await server.report(server.journal.snapshot());
        await server.report(server.journal.heartbeat());
        return replicas;
    }

    /** Follows the App's rollouts until none is open, the Agent applying each step. */
    async function settle(appId: string, server: FakeServer, behaviour = asAsked) {
        const rollBack: string[] = [];
        for (let round = 0; round < 20; round++) {
            rollBack.push(...(await rolloutService.follow(appId)));
            await db().appVolume.updateMany({ where: { appId, state: "CREATING" }, data: { state: "READY" } });
            await agentApplies(server, behaviour);
            if ((await db().rollout.count({ where: { appId, endedAt: null } })) === 0) return rollBack;
        }
        throw new Error("The rollout did not settle.");
    }

    /** Delivers the Server's work until it received an item of the kind it had not. */
    async function next(server: FakeServer, kind: AgentWorkItem["kind"], seen: Set<string>): Promise<Work> {
        for (let round = 0; round < 50; round++) {
            await agentWorkService.deliver(server.id);
            const item = server.operations(kind).find(({ id }) => !seen.has(id));
            if (item) {
                seen.add(item.id);
                return item as Work;
            }
            await new Promise((resolve) => setImmediate(resolve));
        }
        throw new Error(`The Server received no ${kind} item.`);
    }

    async function succeed(server: FakeServer, item: Work, data: unknown = null) {
        await server.sendResult({
            workId: item.id,
            attempt: 1,
            state: "SUCCEEDED",
            output: null,
            error: null,
            data: data as never,
        });
    }

    return { agentApplies, settle, next, succeed };
}
