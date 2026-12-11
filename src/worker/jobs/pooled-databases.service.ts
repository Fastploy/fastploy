import dataAccess from "@/server/adapters/db.client";
import appService from "@/server/apps/app.service";
import connectionPoolerService from "@/server/apps/connection-pooler.service";
import appDeploymentService from "@/server/deployments/app-deployment.service";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import scheduleService from "./schedule.service";

const CONCURRENCY = 4;
const RETRY_MS = 60_000;
const READY_DATABASE = { role: "APP", desiredState: "RUN", ready: true } as const;

type Prepared = { data: string; retryAt?: number };

/**
 * Gives a pooled PostgreSQL database the role, function and grants its PgBouncer signs clients in with
 * (`poolerRoleSql`) whenever its data may lack them: a restore brings back the database of the Backup, which may be
 * older than its pooling, and a dump is restored without grants. So it follows every restore that ended and every
 * Replica that started, as a deploy, a move or a Volume restore starts one.
 */
class PooledDatabasesService {
    /** What each database was last prepared for. A worker that starts knows none, so it prepares them all once. */
    private readonly prepared = new Map<string, Prepared>();

    /** While an encryption key rotation runs, `followEncryptionKey` prepares every pooled database every 5 minutes. */
    configure() {
        if (process.env.FP_ENCRYPTION_KEY_PREVIOUS) return;
        scheduleService.scheduleJob("pooled-databases", "*/10 * * * * *", () => this.prepareChanged());
    }

    async prepareChanged(now = Date.now()): Promise<void> {
        const databases = await this.preparable();
        const due = databases.filter(({ appId, data }) => {
            const last = this.prepared.get(appId);
            return last?.data !== data || (last.retryAt !== undefined && now >= last.retryAt);
        });
        await mapConcurrent(due, CONCURRENCY, ({ appId }) =>
            this.prepare(appId, now).catch((error: unknown) =>
                console.error(`[Pooler] The database of App ${appId} was not prepared; it retries.`, error),
            ),
        );
    }

    /** Under the App's lock, which a restore takes to start: none begins to write the database meanwhile. */
    private async prepare(appId: string, now: number) {
        await appDeploymentService.withAppLock(appId, async () => {
            const [database] = await this.preparable(appId);
            if (!database) return;
            this.prepared.set(appId, { data: database.data, retryAt: now + RETRY_MS });
            await connectionPoolerService.prepareDatabase(await appService.getExtendedForExecution(appId));
            this.prepared.set(appId, { data: database.data });
        });
    }

    /** The pooled databases that answer and that no restore is writing, each with what tells its data apart. */
    private async preparable(appId?: string) {
        const apps = await dataAccess.client.app.findMany({
            where: {
                id: appId,
                appType: "POSTGRES",
                connectionPooling: true,
                deletionStatus: null,
                replicaRows: { some: READY_DATABASE },
                restoreRuns: { none: { activeTargetKey: { not: null } } },
            },
            select: {
                id: true,
                replicaRows: {
                    where: READY_DATABASE,
                    orderBy: { createdAt: "desc" },
                    take: 1,
                    select: { id: true },
                },
                restoreRuns: {
                    where: { finishedAt: { not: null } },
                    orderBy: { finishedAt: "desc" },
                    take: 1,
                    select: { id: true },
                },
            },
        });
        return apps.map(({ id, replicaRows, restoreRuns }) => ({
            appId: id,
            data: [...replicaRows, ...restoreRuns].map((row) => row.id).join(" "),
        }));
    }
}

const pooledDatabasesService = new PooledDatabasesService();
export default pooledDatabasesService;
