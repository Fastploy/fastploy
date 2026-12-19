import type { Prisma } from "@prisma/client";
import dataAccess from "@/server/adapters/db.client";
import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";
import type { UserSession } from "@/shared/model/sim-session.model";
import { UserGroupUtils } from "@/shared/utils/role.utils";
import { SERVER_REACH, serverReach } from "../compute/server-connection.utils";
import { volumeWorkHolds } from "../runtime/volume-work-holds.utils";
import { appLiveStatus } from "./app-live-status.utils";

export interface AppLookupInfo {
    appName: string;
    projectId: string;
    projectName: string;
    environmentId: string;
    computeId: string;
}

const LIVE_APP = {
    id: true,
    name: true,
    projectId: true,
    environmentId: true,
    desiredState: true,
    stoppedAt: true,
    healthCheckStartPeriodSeconds: true,
    project: { select: { name: true } },
    environment: { select: { compute: { select: { status: true } } } },
    _count: { select: { appVolumes: true } },
    replicaRows: {
        where: { role: "APP" },
        select: {
            id: true,
            desiredState: true,
            phase: true,
            ready: true,
            message: true,
            startedAt: true,
            rolloutId: true,
            replacesId: true,
            server: { select: { name: true, lossConfirmedAt: true, ...SERVER_REACH } },
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    },
    rollouts: {
        orderBy: { startedAt: "desc" },
        take: 1,
        select: {
            id: true,
            deploymentId: true,
            replicas: true,
            minReadySeconds: true,
            acceptedAt: true,
            endedAt: true,
            startedAt: true,
            deployment: { select: { createdAt: true, _count: { select: { rollouts: true } } } },
        },
    },
    deployments: {
        orderBy: { sequence: "desc" },
        take: 1,
        select: { id: true, status: true, errorMessage: true, createdAt: true, buildJobName: true },
    },
} satisfies Prisma.AppSelect;

/** Read from PostgreSQL alone; a live page never asks a Compute. */
class DeploymentLiveStatusService {
    async getAppLookupForSession(session: UserSession): Promise<Map<string, AppLookupInfo>> {
        const apps = await dataAccess.client.app.findMany({
            where: { project: { organizationId: session.organizationId } },
            select: {
                id: true,
                name: true,
                projectId: true,
                environmentId: true,
                project: { select: { name: true } },
                environment: { select: { computeId: true } },
            },
        });
        const appLookup = new Map<string, AppLookupInfo>();

        for (const app of apps) {
            if (!UserGroupUtils.sessionHasReadAccessForApp(session, app.id)) continue;
            appLookup.set(app.id, {
                appName: app.name,
                projectId: app.projectId,
                projectName: app.project.name,
                environmentId: app.environmentId,
                computeId: app.environment.computeId,
            });
        }
        return appLookup;
    }

    async statusOf(appIds: string[], now = new Date()): Promise<AppLiveStatusModel[]> {
        if (appIds.length === 0) return [];
        const apps = await dataAccess.client.app.findMany({ where: { id: { in: appIds } }, select: LIVE_APP });
        const [serving, holding] = await Promise.all([
            servingRollouts(apps.flatMap(({ id, rollouts: [rollout] }) => (failed(rollout) ? [id] : []))),
            volumeWorkHolds(appIds),
        ]);
        return apps.map((app) =>
            appLiveStatus({
                app: {
                    appId: app.id,
                    appName: app.name,
                    projectId: app.projectId,
                    projectName: app.project.name,
                    environmentId: app.environmentId,
                    desiredState: app.desiredState,
                    stoppedAt: app.stoppedAt,
                    keepsData: app._count.appVolumes > 0,
                    startPeriodSeconds: app.healthCheckStartPeriodSeconds,
                },
                computeStatus: app.environment.compute.status,
                latest: app.deployments[0],
                rollout: app.rollouts[0],
                serving: serving.get(app.id),
                holdingWork: holding.get(app.id),
                replicas: app.replicaRows.map(({ server, ...replica }) => ({
                    ...replica,
                    server: {
                        name: server.name,
                        reach: serverReach(server, now),
                        lossConfirmed: !!server.lossConfirmedAt,
                    },
                })),
                now,
            }),
        );
    }
}

const failed = (rollout?: { acceptedAt: Date | null; endedAt: Date | null }) =>
    !!rollout?.endedAt && !rollout.acceptedAt;

/** The last accepted rollout of each App whose newest one failed: its Replicas are the ones that serve. */
async function servingRollouts(appIds: string[]) {
    if (appIds.length === 0) return new Map<string, { id: string; replicas: number }>();
    const rollouts = await dataAccess.client.rollout.findMany({
        where: { appId: { in: appIds }, acceptedAt: { not: null } },
        orderBy: { startedAt: "desc" },
        distinct: ["appId"],
        select: { id: true, appId: true, replicas: true },
    });
    return new Map(rollouts.map(({ appId, ...rollout }) => [appId, rollout]));
}

const deploymentLiveStatusService = new DeploymentLiveStatusService();
export default deploymentLiveStatusService;
