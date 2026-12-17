import type { DeploymentPage } from "@/shared/contracts/app/deployments";
import dataAccess from "../adapters/db.client";
import runtimeClient from "../runtime/runtime-client";
import deploymentService from "./deployment.service";

/** Statuses of a Deployment whose image ran: the one the App runs, and one a later one replaced. */
const RAN = ["APPLIED", "SUPERSEDED"];

const OTHER = { id: true, createdAt: true, gitCommitHash: true, image: true, imageDigest: true } as const;

type Other = {
    id: string;
    createdAt: Date;
    gitCommitHash: string | null;
    image: string | null;
    imageDigest: string | null;
};

const other = (row: Other | null) =>
    row && {
        deploymentId: row.id,
        createdAt: row.createdAt,
        gitCommit: row.gitCommitHash ?? undefined,
        image: row.image ?? undefined,
        imageDigest: row.imageDigest ?? undefined,
    };

/** Its live Replicas on each Server, in the order the Servers first show up. */
async function replicasOf(appId: string, deploymentId: string): Promise<DeploymentPage["replicas"]> {
    const live = (await runtimeClient.liveReplicas(appId)).filter((replica) => replica.deploymentId === deploymentId);
    const servers = new Map<string, { server: string; replicas: number; ready: number }>();
    for (const { serverName, ready } of live) {
        const server = servers.get(serverName) ?? { server: serverName, replicas: 0, ready: 0 };
        server.replicas += 1;
        if (ready) server.ready += 1;
        servers.set(serverName, server);
    }
    return [...servers.values()];
}

/** What a Deployment's own page shows beyond its row in the App's history. */
class DeploymentPageService {
    async get(appId: string, deploymentId: string): Promise<DeploymentPage | undefined> {
        const db = dataAccess.client;
        const [request, deployment, rollout, replicas] = await Promise.all([
            db.appDeployment.findFirst({
                where: { id: deploymentId, appId },
                select: {
                    sequence: true,
                    createdAt: true,
                    buildStartedAt: true,
                    buildFinishedAt: true,
                    app: {
                        select: {
                            name: true,
                            projectId: true,
                            environmentId: true,
                            project: { select: { name: true } },
                            environment: { select: { name: true } },
                        },
                    },
                },
            }),
            deploymentService.getDeploymentHistoryEntryById(appId, deploymentId),
            // A restart rolls the same Deployment out again; its latest rollout is the one that runs.
            db.rollout.findFirst({
                where: { deploymentId },
                orderBy: { startedAt: "desc" },
                select: { startedAt: true, acceptedAt: true, endedAt: true },
            }),
            replicasOf(appId, deploymentId),
        ]);
        if (!request) return undefined;
        // The history lists every Deployment that has a request, so one missing from it is a fault, not "not found".
        if (!deployment) throw new Error(`The history of App ${appId} does not list Deployment ${deploymentId}.`);
        const [previous, serving] = await Promise.all([
            db.appDeployment.findFirst({
                where: { appId, status: { in: RAN }, sequence: { lt: request.sequence } },
                orderBy: { sequence: "desc" },
                select: OTHER,
            }),
            db.appDeployment.findFirst({
                where: { appId, status: "APPLIED", id: { not: deploymentId } },
                orderBy: { sequence: "desc" },
                select: OTHER,
            }),
        ]);
        const { app } = request;
        return {
            app: {
                id: appId,
                name: app.name,
                projectId: app.projectId,
                projectName: app.project.name,
                environmentId: app.environmentId,
                environmentName: app.environment.name,
            },
            deployment,
            times: {
                requestedAt: request.createdAt,
                buildStartedAt: request.buildStartedAt,
                buildFinishedAt: request.buildFinishedAt,
                rolloutStartedAt: rollout?.startedAt ?? null,
                liveAt: rollout?.acceptedAt ?? null,
                rolloutEndedAt: rollout?.endedAt ?? null,
            },
            replicas,
            previous: other(previous),
            serving: other(serving),
        };
    }
}

const deploymentPageService = new DeploymentPageService();
export default deploymentPageService;
