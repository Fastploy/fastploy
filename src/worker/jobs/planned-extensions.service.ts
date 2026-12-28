import dataAccess from "@/server/adapters/db.client";
import postgresExtensionService from "@/server/apps/postgres-extension.service";
import { dlog } from "@/server/deployments/deployment-logs.service";
import { liveChanges } from "@/server/utils/live-changes.utils";
import { postgresExtensionLabel } from "@/shared/model/postgres-database.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import scheduleService from "./schedule.service";

const CONCURRENCY = 4;
const RETRY_MS = 60_000;

/**
 * Creates the extensions chosen before a database's first deploy, once it answers. One that fails says why on the
 * Extensions tab and in the Deployment's log, and is tried again every minute until it works or someone turns it off.
 */
class PlannedExtensionsService {
    configure() {
        scheduleService.scheduleJob("planned-extensions", "*/10 * * * * *", () => this.createDue());
    }

    async createDue(now = Date.now()): Promise<void> {
        const due = await dataAccess.client.plannedPostgresExtension.findMany({
            where: {
                OR: [{ triedAt: null }, { triedAt: { lte: new Date(now - RETRY_MS) } }],
                app: {
                    deletionStatus: null,
                    replicaRows: { some: { role: "APP", desiredState: "RUN", ready: true } },
                    rollouts: { some: { acceptedAt: { not: null } }, none: { endedAt: null } },
                    restoreRuns: { none: { activeTargetKey: { not: null } } },
                },
            },
            orderBy: [{ appId: "asc" }, { name: "asc" }],
            select: { appId: true, name: true, problem: true },
        });
        const byApp = Map.groupBy(due, ({ appId }) => appId);
        await mapConcurrent([...byApp], CONCURRENCY, async ([appId, extensions]) => {
            // One at a time: CASCADE installs shared dependencies, which two at once would race on.
            for (const extension of extensions) await this.create(extension, now);
            liveChanges.publish({ topic: "app", id: appId });
        });
    }

    private async create(
        { appId, name, problem }: { appId: string; name: string; problem: string | null },
        now: number,
    ) {
        try {
            await postgresExtensionService.install(appId, name);
            await this.log(appId, `Added the ${postgresExtensionLabel(name)} extension.`);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            // PostgreSQL ends its messages without a period, and what follows is a sentence.
            const reason = message.replace(/[^.!?]$/, "$&.");
            console.error(`[Extensions] ${name} of App ${appId} was not created; it retries.`, error);
            await dataAccess.client.plannedPostgresExtension.updateMany({
                where: { appId, name },
                data: { problem: reason, triedAt: new Date(now) },
            });
            if (reason !== problem)
                await this.log(
                    appId,
                    `Error: ${postgresExtensionLabel(name)} was not added: ${reason} It is tried again every minute.`,
                );
        }
    }

    private async log(appId: string, line: string) {
        const running = await dataAccess.client.appDeployment.findFirst({
            where: { appId, status: "APPLIED" },
            orderBy: { sequence: "desc" },
            select: { id: true },
        });
        if (running) await dlog(running.id, line);
    }
}

const plannedExtensionsService = new PlannedExtensionsService();
export default plannedExtensionsService;
