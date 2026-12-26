import type { DatabaseUpgrade, Task } from "@prisma/client";
import { ServiceException } from "@/shared/model/service.exception.model";
import { type PostgresMajor, withRequiredExtensions } from "@/shared/postgres/postgres-catalog";
import dataAccess from "../adapters/db.client";
import taskService from "../runtime/task.service";
import workloadDesiredService from "../runtime/workload-desired.service";
import { AppTemplateUtils } from "./app-template.utils";
import { postgresUpgradeContainer, postgresUpgradeImages } from "./managed-postgres.utils";
import postgresImageMirrorService from "./postgres-image-mirror.service";
import { DEFAULT_PGDATA, upgradeTaskSource } from "./postgres-upgrade.utils";

/** pg_upgrade --link takes minutes, ANALYZE of what lacks statistics more on a big one. */
const UPGRADE_TIMEOUT_SECONDS = 6 * 3_600;
const DEADLINE_GRACE_MS = 15 * 60_000;
/** The official image runs PostgreSQL as this user when a spec names none. */
const POSTGRES_IMAGE_USER = { uid: 999, gid: 999 };

/** The Agent task that runs pg_upgrade on the copy of a PostgreSQL database's Volume. */
class PostgresUpgradeTaskService {
    isPastDeadline(task: Task) {
        return task.createdAt.getTime() < Date.now() - UPGRADE_TIMEOUT_SECONDS * 1_000 - DEADLINE_GRACE_MS;
    }

    async start(upgrade: DatabaseUpgrade): Promise<Task> {
        const { default: appService } = await import("./app.service");
        const app = await appService.getExtendedForExecution(upgrade.appId);
        const volume = await dataAccess.client.appVolume.findUniqueOrThrow({
            where: { id: upgrade.volumeId },
            select: { serverId: true, containerMountPath: true },
        });
        if (!volume.serverId) throw new ServiceException("The database's Volume is on no Server.");
        const running = await dataAccess.client.appDeployment.findFirst({
            where: { appId: upgrade.appId, status: "APPLIED" },
            orderBy: { createdAt: "desc" },
            select: { id: true, postgresExtensions: true },
        });
        const spec = running ? await workloadDesiredService.specOf(running.id) : undefined;
        const database = AppTemplateUtils.getDatabaseModelFromApp(app);
        const from = {
            major: Number(upgrade.fromVersion) as PostgresMajor,
            extensions: withRequiredExtensions([...app.postgresExtensions, ...(running?.postgresExtensions ?? [])]),
        };
        const to = Number(upgrade.toVersion) as PostgresMajor;
        await postgresImageMirrorService.ensure(app.environment.computeId, postgresUpgradeImages({ from, to }));
        return taskService.startOwn({
            appId: upgrade.appId,
            source: upgradeTaskSource(upgrade.id),
            timeoutSeconds: UPGRADE_TIMEOUT_SECONDS,
            placement: { serverId: volume.serverId },
            needs: [],
            main: postgresUpgradeContainer({
                from,
                to,
                volume: { handle: upgrade.replacementHandle, path: volume.containerMountPath },
                user: spec?.user ?? POSTGRES_IMAGE_USER,
                variables: {
                    PGDATA: app.variables.PGDATA || DEFAULT_PGDATA,
                    POSTGRES_USER: database.username,
                    POSTGRES_DB: database.databaseName,
                },
            }),
            sidecars: [],
        });
    }
}

const postgresUpgradeTaskService = new PostgresUpgradeTaskService();
export default postgresUpgradeTaskService;
