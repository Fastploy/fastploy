import dataAccess from "@/server/adapters/db.client";
import appService from "@/server/apps/app.service";
import postgresImageMirrorService from "@/server/apps/postgres-image-mirror.service";
import { ImageStorageBusyException } from "@/server/builds/registry.service";
import computeRegistryService from "@/server/compute/compute-registry.service";
import appDeploymentService, { decodeAppDeploymentSnapshot } from "@/server/deployments/app-deployment.service";
import deploymentService from "@/server/deployments/deployment.service";
import { dlog } from "@/server/deployments/deployment-logs.service";
import { recordedErrorMessage } from "@/server/utils/api-response.utils";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import scheduleService from "./schedule.service";

/** Each copy waits for its Compute's registry, which takes one copy at a time. */
const DEPLOYMENT_CONCURRENCY = 4;
/** A collection of the registry's garbage takes a few minutes; one still running after this is stuck. */
const STORAGE_WAIT_MINUTES = 30;

/**
 * A PostgreSQL Deployment whose images its Compute's registry lacks waits queued while this copies them, outside the
 * request that deployed it and the App's lock, and then runs it on. `fastploy_image_copy` starts a copy; the sweep
 * every minute starts again those a stopped worker left.
 */
class DeploymentImageCopyService {
    private readonly copying = new Set<string>();

    configure() {
        scheduleService.scheduleJob("deployment-image-copies", "* * * * *", () => this.copyAwaiting());
    }

    async copyAwaiting() {
        const awaiting = await appDeploymentService.getAwaitingImageCopy();
        await mapConcurrent(awaiting, DEPLOYMENT_CONCURRENCY, ({ appId, id }) => this.copy(appId, id));
    }

    /** Once at a time for each Deployment in this worker; a signal or sweep meanwhile finds it copying. */
    async copy(appId: string, deploymentId: string) {
        if (this.copying.has(deploymentId)) return;
        this.copying.add(deploymentId);
        try {
            if (await this.copyImages(appId, deploymentId)) await appService.buildAndDeploy(appId, false, deploymentId);
        } catch (error) {
            console.error(`[Deployments] Deployment ${deploymentId} did not go on after its image copy.`, error);
        } finally {
            this.copying.delete(deploymentId);
        }
    }

    /** False when it no longer waits, such as after a cancel, or the copy failed it. */
    private async copyImages(appId: string, deploymentId: string) {
        const request = await dataAccess.client.appDeployment.findUnique({
            where: { id: deploymentId },
            select: {
                appId: true,
                status: true,
                imageCopyStartedAt: true,
                imageStorageBusySince: true,
                encryptedApp: true,
            },
        });
        if (request?.appId !== appId || request.status !== "PENDING" || !request.imageCopyStartedAt) return false;
        const app = decodeAppDeploymentSnapshot(request.encryptedApp);
        const { computeId } = app.environment;
        if (await computeRegistryService.collecting(computeId))
            return this.waitForStorage(appId, deploymentId, request.imageStorageBusySince);
        if (request.imageStorageBusySince) await appDeploymentService.imageStorageBusy(appId, deploymentId, null);
        await dlog(
            deploymentId,
            "Copying the PostgreSQL image to your Compute. After a PostgreSQL update this takes a few minutes, longer on a slow connection; the deploy goes on once it is there.",
        );
        try {
            await postgresImageMirrorService.ensure(computeId, await deploymentService.postgresImagesOf(app));
        } catch (error) {
            if (error instanceof ImageStorageBusyException) {
                // Counts on from the first wait, so storage that never answers fails the Deployment in the end.
                const since = request.imageStorageBusySince;
                if (since) await appDeploymentService.imageStorageBusy(appId, deploymentId, since);
                return this.waitForStorage(appId, deploymentId, since);
            }
            const reason = recordedErrorMessage(error).replace(/\.?$/, ".");
            const failure = `The PostgreSQL image could not be copied to your Compute: ${reason} Deploy again to retry.`;
            await dlog(deploymentId, failure);
            await appDeploymentService.endImageCopy(appId, deploymentId, failure);
            return false;
        }
        await dlog(deploymentId, "Copied the PostgreSQL image to your Compute.");
        await appDeploymentService.endImageCopy(appId, deploymentId);
        return true;
    }

    /** The sweep tries again each minute, as a build waits to start; storage busy past the limit fails it. */
    private async waitForStorage(appId: string, deploymentId: string, since: Date | null) {
        if (!since) {
            await appDeploymentService.imageStorageBusy(appId, deploymentId, new Date());
            await dlog(
                deploymentId,
                "Waiting for your Compute's image storage, which is starting or freeing space. The PostgreSQL image is copied once it is done, usually within a few minutes.",
            );
            return false;
        }
        if (Date.now() - since.getTime() < STORAGE_WAIT_MINUTES * 60_000) return false;
        const failure = `Your Compute's image storage was not ready after ${STORAGE_WAIT_MINUTES} minutes, so the PostgreSQL image was not copied. Deploy again to retry.`;
        await dlog(deploymentId, failure);
        await appDeploymentService.endImageCopy(appId, deploymentId, failure);
        return false;
    }
}

const deploymentImageCopyService = new DeploymentImageCopyService();
export default deploymentImageCopyService;
