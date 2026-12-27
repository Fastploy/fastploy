import type { Prisma } from "@prisma/client";
import dataAccess from "../adapters/db.client";
import runtimeClient from "../runtime/runtime-client";
import { HOLD_COMMAND } from "./connection-pooler.utils";

/**
 * Writes PostgreSQL's changed memory to its Volume, which it would otherwise do as it stops, while every client waits.
 */
const CHECKPOINT = [
    "sh",
    "-c",
    'PGPASSWORD="$POSTGRES_PASSWORD" exec psql -X --no-password -U "$POSTGRES_USER" -d postgres -Atc CHECKPOINT',
];
const CHECKPOINT_TIMEOUT_SECONDS = 60;
const HOLD_TIMEOUT_SECONDS = 5;

/** Shortens what clients notice of a database that restarts or moves. A step that fails never keeps it from that. */
class DatabasePauseService {
    /** The database serves until its pooler holds the queries, which wait there instead of failing. */
    async beforeStop(appIds: string[]): Promise<void> {
        const ready = { appId: { in: appIds }, desiredState: "RUN", ready: true };
        await this.runIn(
            { ...ready, role: "APP", app: { appType: "POSTGRES" } },
            CHECKPOINT,
            CHECKPOINT_TIMEOUT_SECONDS,
            "database writes its changes only as it stops",
        );
        await this.runIn(
            { ...ready, role: "POOLER" },
            HOLD_COMMAND,
            HOLD_TIMEOUT_SECONDS,
            "pooler does not hold its queries",
        );
    }

    private async runIn(where: Prisma.ReplicaWhereInput, command: string[], timeoutSeconds: number, otherwise: string) {
        const replicas = await dataAccess.client.replica.findMany({
            where,
            select: { id: true, appId: true, environmentId: true, serverId: true },
        });
        await Promise.all(
            replicas.map(async ({ id, ...replica }) => {
                try {
                    const ran = await runtimeClient.runInContainer(
                        { ...replica, replicaId: id },
                        command,
                        timeoutSeconds,
                    );
                    if (ran.failed) throw new Error(ran.stderr || (ran.exit.error ?? "The command failed."));
                } catch (error) {
                    console.warn(`[Pause] App ${replica.appId}'s ${otherwise}.`, error);
                }
            }),
        );
    }
}

const databasePauseService = new DatabasePauseService();
export default databasePauseService;
