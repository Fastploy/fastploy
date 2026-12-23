import dataAccess from "@/server/adapters/db.client";
import appService from "@/server/apps/app.service";
import connectionPoolerService from "@/server/apps/connection-pooler.service";
import postgresImageMirrorService from "@/server/apps/postgres-image-mirror.service";
import backupPolicyService from "@/server/backups/backup-policy.service";
import registryService from "@/server/builds/registry.service";
import agentRequestService from "@/server/compute/agent-request.service";
import agentSessionService from "@/server/compute/agent-session.service";
import agentWorkService from "@/server/compute/agent-work.service";
import computeCredentialsService from "@/server/compute/compute-credentials.service";
import computeStorageUsageService from "@/server/compute/compute-storage-usage.service";
import entranceService from "@/server/compute/entrance.service";
import securityActivityService from "@/server/compute/security-activity.service";
import serverAgentUpdateService from "@/server/compute/server-agent-update.service";
import serverMeshService from "@/server/compute/server-mesh.service";
import serverReachabilityService from "@/server/compute/server-reachability.service";
import trafficBlockingService from "@/server/compute/traffic-blocking.service";
import appDeploymentService from "@/server/deployments/app-deployment.service";
import maintenanceTasksService from "@/server/platform/maintenance-tasks.service";
import platformArtifactService from "@/server/platform/platform-artifact.service";
import { pruneRuntimeRecords } from "@/server/runtime/runtime-record-retention.utils";
import { pruneActivity } from "@/server/utils/activity-retention.utils";
import { pruneRateLimitBuckets } from "@/server/utils/rate-limit-bucket.utils";
import { pruneExpiredRecords } from "@/server/utils/record-retention.utils";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import scheduleService from "./schedule.service";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Pooled databases given the new encryption key's password at once. */
const POOLER_CONCURRENCY = 4;

class MaintenanceService {
    configureMaintenanceCronJobs() {
        // A new release frees the ones before it at once, before the next backup copies them.
        void this.pruneStoredReleases().catch((error) =>
            console.error("[Maintenance] Removing stored platform releases failed.", error),
        );
        // What has no default Backups yet, such as one whose default failed, gets them now and every 5 minutes.
        void this.backUpMissingDefaults();
        scheduleService.scheduleJob(
            "daily-maintenance",
            "0 6 * * *",
            async () => {
                const tasks = [
                    // Only what no operation still uses: none runs for a day.
                    () => maintenanceTasksService.deleteTempFiles(DAY_MS),
                    () => this.pruneStoredReleases(),
                    () => this.forgetOldDeploymentSnapshots(),
                    () => securityActivityService.prune(),
                ];
                await Promise.all(
                    tasks.map((task) =>
                        task().catch((error) => console.error("[Maintenance] Daily maintenance failed.", error)),
                    ),
                );
            },
            60 * 60_000,
        );
        // Expired blocked addresses, Cloudflare's ranges at the proxy, and this month's DB-IP country data.
        scheduleService.scheduleJob(
            "traffic-blocking",
            "*/10 * * * *",
            () =>
                trafficBlockingService
                    .reconcile()
                    .catch((error) => console.error("[Maintenance] Traffic blocking could not be reconciled.", error)),
            9 * 60_000,
        );
        // Protocol 1's request nonces, which refuse a replay only while they are within their ten minutes.
        scheduleService.scheduleJob("agent-request-nonces", "*/10 * * * *", () =>
            agentRequestService
                .sweepExpired()
                .then(() => undefined)
                .catch((error) => console.error("[Maintenance] Expired Agent request nonces were not deleted.", error)),
        );
        // Protocol 1's sessions whose gateway stopped reporting them, even when no gateway reports at all, and the
        // closed ones after a week. Every minute, so a session is closed as lost at most 2.5 minutes after its last
        // renewal; both statements read an index.
        scheduleService.scheduleJob("agent-sessions", "* * * * *", () =>
            agentSessionService
                .sweep()
                .catch((error) => console.error("[Maintenance] Lost Agent sessions were not closed.", error)),
        );
        // Protocol 1's work: what no Agent took before its deadline fails, and every Server with a session is sent its
        // pending work again, in case a wake-up or an answer was lost.
        scheduleService.scheduleJob("agent-work", "*/5 * * * *", () =>
            agentWorkService
                .reconcile()
                .catch((error) => console.error("[Maintenance] Agent work was not reconciled.", error)),
        );
        // A probe or trial that never answers fails on time. The probe's TCP results decide the entrances, published
        // right after.
        scheduleService.scheduleJob("server-mesh", "* * * * *", async () => {
            await serverReachabilityService
                .sweep()
                .catch((error) => console.error("[Maintenance] Servers' reachability was not probed.", error));
            await entranceService
                .reconcile()
                .catch((error) => console.error("[Maintenance] Entrances were not published.", error));
            await serverMeshService
                .replanSteps()
                .catch((error) => console.error("[Maintenance] Mesh path changes were not advanced.", error));
        });
        // While a key rotation runs; a database that is down gets it once it runs.
        if (process.env.FP_ENCRYPTION_KEY_PREVIOUS)
            scheduleService.scheduleJob("pooler-encryption-key", "*/5 * * * *", () =>
                this.followEncryptionKey().catch((error) =>
                    console.error("[Maintenance] Connection poolers could not take the new key.", error),
                ),
            );
        // Storage credentials per Compute prefix: each is minted again after a third of its life, at most
        // 12 hours, and an Alert opens for a Server that holds one nearing its expiry.
        scheduleService.scheduleJob("compute-credentials", "17 * * * *", () =>
            computeCredentialsService
                .rotate()
                .catch((error) => console.error("[Maintenance] Storage credentials were not renewed.", error)),
        );
        // Each Compute's registry: a registry whose Server was lost starts on another one within a minute,
        // and every hour the images no deployment needs any more go, and the registry collects their layers.
        scheduleService.scheduleJob("compute-registry", "* * * * *", () =>
            computeCredentialsService
                .followRegistries()
                .catch((error) => console.error("[Maintenance] Registries were not placed.", error)),
        );
        scheduleService.scheduleJob(
            "registry-cleanup",
            "37 * * * *",
            () =>
                registryService
                    .pruneAll()
                    .catch((error) => console.error("[Maintenance] Registries were not cleaned up.", error)),
            30 * 60_000,
        );
        // The release's PostgreSQL images in each Compute's registry, copied once per release and Compute.
        scheduleService.scheduleJob(
            "postgres-images",
            "*/10 * * * *",
            () =>
                postgresImageMirrorService
                    .ensureAll()
                    .catch((error) => console.error("[Maintenance] PostgreSQL images were not copied.", error)),
            // The copies to a Server on a slow link take hours.
            24 * 60 * 60_000,
        );
        // What each Compute keeps in object storage, listed once a day.
        scheduleService.scheduleJob(
            "compute-storage-usage",
            "29 4 * * *",
            () =>
                computeStorageUsageService
                    .measure()
                    .catch((error) => console.error("[Maintenance] Compute storage was not measured.", error)),
            2 * 60 * 60_000,
        );
        // The public routes' rate limit buckets whose windows ended, so the table holds only the last hour's clients.
        scheduleService.scheduleJob("rate-limit-buckets", "23 * * * *", () =>
            pruneRateLimitBuckets().then(
                () => undefined,
                (error: unknown) => console.error("[Maintenance] Rate limit buckets could not be pruned.", error),
            ),
        );
        // Activity keeps 90 days.
        scheduleService.scheduleJob("activity-retention", "41 3 * * *", () =>
            pruneActivity().then(
                () => undefined,
                (error: unknown) => console.error("[Maintenance] Old Activity could not be deleted.", error),
            ),
        );
        scheduleService.scheduleJob("record-retention", "47 3 * * *", () =>
            pruneExpiredRecords().then(
                () => undefined,
                (error: unknown) => console.error("[Maintenance] Expired records could not be deleted.", error),
            ),
        );
        scheduleService.scheduleJob("backup-defaults", "*/5 * * * *", () => this.backUpMissingDefaults(), 30 * 60_000);
    }

    private async backUpMissingDefaults() {
        await backupPolicyService
            .backUpMissingDefaults()
            .catch((error) => console.error("[Maintenance] Default Backups could not be checked.", error));
    }

    async forgetOldDeploymentSnapshots() {
        const cleared = await appDeploymentService.forgetOldSnapshots();
        if (cleared) console.log(`[Maintenance] Cleared the settings of ${cleared} old Deployments.`);
        const { artifacts, specs } = await pruneRuntimeRecords();
        if (artifacts || specs)
            console.log(`[Maintenance] Deleted ${artifacts} sealed bundles and ${specs} runtime specs nothing uses.`);
    }

    /**
     * PgBouncer's role in a pooled PostgreSQL database has a password derived from FP_ENCRYPTION_KEY
     * (`poolerRolePassword`). After the key changed, the next deploy would give PgBouncer a password the database
     * does not have, so each pooled database takes the new one first, under the App's lock like a deploy.
     */
    async followEncryptionKey() {
        const apps = await dataAccess.client.app.findMany({
            where: { appType: "POSTGRES", connectionPooling: true, deletionStatus: null },
            select: { id: true },
        });
        const followed = await mapConcurrent(apps, POOLER_CONCURRENCY, ({ id }) =>
            appDeploymentService
                .withAppLock(id, async () => {
                    const app = await appService.getExtendedForExecution(id);
                    await connectionPoolerService.prepareDatabase(app);
                    await connectionPoolerService.reconcile(app);
                    return true;
                })
                .catch((error: unknown) => {
                    console.error(
                        `[Maintenance] Connection pooling of App ${id} could not take the new key yet.`,
                        error,
                    );
                    return false;
                }),
        );
        if (followed.every(Boolean)) console.log(`[Maintenance] ${apps.length} connection poolers use the new key.`);
    }

    /** Agent binaries of platform releases no Server can still be updated to. */
    async pruneStoredReleases() {
        const removed = await platformArtifactService.pruneReleases(
            await serverAgentUpdateService.platformVersionsInUse(),
        );
        if (removed.length) console.log(`[Maintenance] Removed stored platform releases ${removed.join(", ")}.`);
    }
}

const maintenanceService = new MaintenanceService();
export default maintenanceService;
