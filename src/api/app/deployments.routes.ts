import { bind } from "@/api/bind";
import { requireApiAppAccess } from "@/api/v1/app/app-access";
import dataAccess from "@/server/adapters/db.client";
import appService from "@/server/apps/app.service";
import { appForViewer, appRoleOf } from "@/server/apps/app-view.utils";
import deploymentPageService from "@/server/deployments/deployment-page.service";
import { pageRead, takePage } from "@/server/utils/cursor-page.utils";
import { deploymentsContracts } from "@/shared/contracts/app/deployments";
import { imageCopyOf } from "@/shared/model/deployment-info.model";
import { ApiNotFoundException } from "@/shared/model/service.exception.model";
import type { UserSession } from "@/shared/model/sim-session.model";
import { UserGroupUtils } from "@/shared/utils/role.utils";

/** All of them for an admin, so the list reads no App first. */
async function readableApps(session: UserSession) {
    const inOrganization = { project: { organizationId: session.organizationId } };
    if (UserGroupUtils.isAdmin(session)) return inOrganization;
    const apps = await dataAccess.client.app.findMany({ where: inOrganization, select: { id: true } });
    const ids = apps.map(({ id }) => id).filter((id) => UserGroupUtils.sessionHasReadAccessForApp(session, id));
    return { ...inOrganization, id: { in: ids } };
}

const ACTIVE_STATUSES = ["PENDING", "BUILDING", "DEPLOYING"];
const DAY_MS = 24 * 60 * 60_000;

function statusFilter(query: { status?: string; state?: "active" | "failed" }) {
    if (query.status) return { status: query.status };
    if (query.state === "active") return { status: { in: ACTIVE_STATUSES } };
    if (query.state === "failed") return { status: "ERROR" };
    return {};
}

function searchFilter(search: string | undefined) {
    if (!search) return {};
    const words = { contains: search, mode: "insensitive" as const };
    return {
        OR: [
            { app: { name: words } },
            { gitCommitHash: { startsWith: search.toLowerCase() } },
            { gitCommitMessage: words },
            { image: words },
        ],
    };
}

export const deploymentsRoutes = [
    bind(deploymentsContracts.listDeployments, async ({ identity: { session }, query }) => {
        const read = pageRead(query.cursor, query.limit);
        const rows = await dataAccess.client.appDeployment.findMany({
            ...read,
            where: {
                ...read.where,
                // An App filter never widens what the person may read.
                app: {
                    AND: [
                        await readableApps(session),
                        {
                            ...(query.appId ? { id: query.appId } : {}),
                            ...(query.projectId ? { projectId: query.projectId } : {}),
                            ...(query.environmentId ? { environmentId: query.environmentId } : {}),
                        },
                    ],
                },
                ...statusFilter(query),
                ...(query.trigger ? { trigger: query.trigger } : {}),
                ...searchFilter(query.search),
            },
            select: {
                id: true,
                appId: true,
                status: true,
                forceBuild: true,
                gitCommitHash: true,
                image: true,
                imageDigest: true,
                gitCommitMessage: true,
                errorMessage: true,
                failedStage: true,
                imageCopyStartedAt: true,
                imageStorageBusySince: true,
                buildStartedAt: true,
                buildFinishedAt: true,
                trigger: true,
                triggeredBy: true,
                createdAt: true,
                app: {
                    select: {
                        name: true,
                        gitBranch: true,
                        project: { select: { id: true, name: true } },
                        environmentId: true,
                        environment: { select: { name: true } },
                    },
                },
            },
        });
        const { items, nextCursor } = takePage(rows, query.limit);
        return {
            items: items.map(
                ({
                    app,
                    imageCopyStartedAt,
                    imageStorageBusySince,
                    buildStartedAt,
                    buildFinishedAt,
                    ...deployment
                }) => ({
                    ...deployment,
                    buildSeconds:
                        buildStartedAt && buildFinishedAt
                            ? Math.round((buildFinishedAt.getTime() - buildStartedAt.getTime()) / 1000)
                            : null,
                    imageCopy: imageCopyOf({ ...deployment, imageCopyStartedAt, imageStorageBusySince }) ?? null,
                    appName: app.name,
                    gitBranch: app.gitBranch,
                    projectId: app.project.id,
                    projectName: app.project.name,
                    environmentId: app.environmentId,
                    environmentName: app.environment.name,
                }),
            ),
            nextCursor,
        };
    }),
    bind(deploymentsContracts.getDeploymentsSummary, async ({ identity: { session } }) => {
        const app = await readableApps(session);
        const failed = { app, status: "ERROR", createdAt: { gte: new Date(Date.now() - DAY_MS) } };
        const [active, failedLastDay, failedLastDayStillRunning] = await Promise.all([
            dataAccess.client.appDeployment.count({ where: { app, status: { in: ACTIVE_STATUSES } } }),
            dataAccess.client.appDeployment.count({ where: failed }),
            dataAccess.client.appDeployment.count({
                where: { ...failed, app: { AND: [app, { deployments: { some: { status: "APPLIED" } } }] } },
            }),
        ]);
        return { active, failedLastDay, failedLastDayStillRunning };
    }),
    // After `/deployments/summary`, which its path would match too.
    bind(deploymentsContracts.getDeployment, async ({ identity, params: { deploymentId } }) => {
        const found = await dataAccess.client.appDeployment.findFirst({
            where: { id: deploymentId, app: { project: { organizationId: identity.session.organizationId } } },
            select: { appId: true },
        });
        if (!found) throw new ApiNotFoundException();
        await requireApiAppAccess(identity, found.appId, "read");
        const [page, app] = await Promise.all([
            deploymentPageService.get(found.appId, deploymentId),
            appService.getExtendedById(found.appId),
        ]);
        if (!page) throw new ApiNotFoundException();
        const { session } = identity;
        return { ...page, app: appForViewer(session, app), role: appRoleOf(session, app.id) };
    }),
];
