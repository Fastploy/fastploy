import { randomUUID } from "node:crypto";
import dataAccess from "@/server/adapters/db.client";
import appService from "@/server/apps/app.service";
import appDeploymentService from "@/server/deployments/app-deployment.service";

const ERROR_MESSAGE = "The image couldn't be pulled.";

/**
 * Each App's Deployments, oldest first, an hour apart and the newest an hour before `now`; an earlier App's are a
 * millisecond older, so lists ordered by start time keep the order the Deployments were made in, and the newest still
 * reads as an hour ago. The app's own services reserve each with the snapshot of the App's settings it runs, then it
 * moves to the status its rollout ended in. Imported only once DATABASE_URL names the test database, which the
 * services' client connects to on import.
 */
export async function createDeployments(
    now: Date,
    triggeredBy: string,
    histories: { appId: string; statuses: string[] }[],
) {
    for (const [historyIndex, { appId, statuses }] of histories.entries()) {
        for (const [index, status] of statuses.entries()) {
            const { id } = await appDeploymentService.reserve(
                appId,
                randomUUID(),
                false,
                { trigger: "deploy", triggeredBy },
                (transaction) => appService.getExtendedForSnapshot(appId, transaction),
            );
            const startedAt = new Date(
                now.getTime() - (statuses.length - index) * 3_600_000 - (histories.length - 1 - historyIndex),
            );
            await dataAccess.client.appDeployment.update({
                where: { id },
                data: {
                    status,
                    ...(status === "ERROR" && { errorMessage: ERROR_MESSAGE, failedStage: "IMAGE" }),
                    createdAt: startedAt,
                    updatedAt: new Date(startedAt.getTime() + 120_000),
                },
            });
        }
    }
    await dataAccess.client.$disconnect();
}
