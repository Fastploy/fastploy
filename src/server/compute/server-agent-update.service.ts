import type { AgentUpdateStatus } from "@prisma/client";
import dataAccess from "../adapters/db.client";
import platformArtifactService from "../platform/platform-artifact.service";
import { signalNodeWork } from "./node-work-signal.utils";

const SERVER_AGENT_COMPONENT = "agent";
const RELEASE_COMPONENT = "compute";

type ServerAgentUpdateOutcome = "SUCCEEDED" | "FAILED" | "ROLLED_BACK";
const STATUS_OF: Record<ServerAgentUpdateOutcome, AgentUpdateStatus> = {
    SUCCEEDED: "SUCCEEDED",
    FAILED: "FAILED",
    ROLLED_BACK: "ROLLED_BACK",
};

/** ROLLED_BACK when the new Agent did not confirm within 90 seconds and the previous one runs again. */
class ServerAgentUpdateService {
    async queueFor(serverId: string, platformVersion: string) {
        const server = await dataAccess.client.computeNode.findUniqueOrThrow({
            where: { id: serverId },
            select: { architecture: true },
        });
        const { artifact } = await platformArtifactService.readArtifact(
            platformVersion,
            RELEASE_COMPONENT,
            server.architecture ?? "",
        );
        const key = { nodeId: serverId, platformVersion, component: SERVER_AGENT_COMPONENT };
        const { architecture, version, sha256, size } = artifact;
        await dataAccess.client.agentUpdateTask.upsert({
            where: { nodeId_platformVersion_component: key },
            create: { ...key, architecture, version, sha256, size },
            update: {},
        });
        signalNodeWork(serverId);
    }

    taskFor(serverId: string, platformVersion: string) {
        return dataAccess.client.agentUpdateTask.findUnique({
            where: {
                nodeId_platformVersion_component: {
                    nodeId: serverId,
                    platformVersion,
                    component: SERVER_AGENT_COMPONENT,
                },
            },
            select: { status: true, version: true, lastError: true },
        });
    }

    /** A Server whose Agent did not take over is sent the update as a new one. */
    async forgetFailed(serverIds: string[], platformVersion: string) {
        await dataAccess.client.agentUpdateTask.deleteMany({
            where: {
                nodeId: { in: serverIds },
                platformVersion,
                component: SERVER_AGENT_COMPONENT,
                status: { in: ["FAILED", "ROLLED_BACK"] },
            },
        });
    }

    async platformVersionsInUse(): Promise<string[]> {
        const tasks = await dataAccess.client.agentUpdateTask.findMany({
            where: { status: "PENDING" },
            select: { platformVersion: true },
            distinct: ["platformVersion"],
        });
        return tasks.map(({ platformVersion }) => platformVersion);
    }

    pendingFor(serverId: string) {
        return dataAccess.client.agentUpdateTask.findFirst({
            where: { nodeId: serverId, component: SERVER_AGENT_COMPONENT, status: "PENDING" },
            orderBy: { createdAt: "asc" },
        });
    }

    async record(serverId: string, taskId: string, outcome: ServerAgentUpdateOutcome, error: string | null) {
        await dataAccess.client.$transaction(async (transaction) => {
            const changed = await transaction.agentUpdateTask.updateManyAndReturn({
                where: { id: taskId, nodeId: serverId, component: SERVER_AGENT_COMPONENT, status: "PENDING" },
                data: { status: STATUS_OF[outcome], lastError: outcome === "SUCCEEDED" ? null : error },
                select: { version: true },
            });
            const [task] = changed;
            if (task && outcome === "SUCCEEDED") {
                await transaction.computeNode.update({ where: { id: serverId }, data: { agentVersion: task.version } });
            }
        });
    }

    async recordInstalled(serverId: string, version: string) {
        await dataAccess.client.computeNode.update({ where: { id: serverId }, data: { agentVersion: version } });
    }
}

export default new ServerAgentUpdateService();
