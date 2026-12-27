import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import netConfigService from "../runtime/net-config.service";
import runtimeClient from "../runtime/runtime-client";
import { runtimeSpecHash } from "../runtime/runtime-spec.utils";
import sealedArtifactService from "../runtime/sealed-artifact.service";
import workloadDesiredService from "../runtime/workload-desired.service";
import { newReplicaId } from "../runtime/workload-plan.utils";
import { KeyedQueue } from "../utils/keyed-queue.utils";
import { eachApart } from "../utils/pass.utils";
import { AppTemplateUtils } from "./app-template.utils";
import {
    HOLD_COMMAND,
    pgbouncerFiles,
    poolerBundle,
    poolerConfigHash,
    poolerRolePassword,
    poolerRoleSql,
    poolerSpec,
} from "./connection-pooler.utils";
import postgresExecService from "./postgres-exec.service";

/** A replaced pooler is out of its private address this long before it stops: new connections reach the new one. */
export const POOLER_DRAIN_MS = 5_000;

const HOLD_TIMEOUT_SECONDS = 5;

const turns = new KeyedQueue("fastploy:pooler");

const POOLER = { role: "POOLER" } as const;
type PoolerRow = { id: string; serverId: string; desiredState: string; ready: boolean; drainingAt: Date | null };

/**
 * A new configuration, or the database on another Server, starts a new pooler; the old one leaves the address once the
 * new one is ready. The database never restarts.
 */
class ConnectionPoolerService {
    /** The database has to be running. */
    async prepareDatabase(app: AppExecutionModel): Promise<void> {
        await postgresExecService.run(app, poolerRoleSql(poolerRolePassword(app.id))).catch((error: unknown) => {
            if (error instanceof ServiceException) throw error;
            console.error(`Could not prepare App ${app.id} for connection pooling`, error);
            throw new ServiceException("PostgreSQL refused the pooler's role. Check the database logs and try again.");
        });
    }

    /** While the database runs nowhere, the pooler waits for it. */
    async reconcile(app: AppExecutionModel): Promise<void> {
        if (app.appType !== "POSTGRES" || !app.connectionPooling) {
            await this.remove(app.id, app.environmentId);
            return;
        }
        const touched = await turns.run(app.id, async () => {
            const serverId = await databaseServer(app.id);
            return serverId ? this.place(app, serverId) : [];
        });
        await this.publish(touched, app.environmentId);
        await this.settle(app.id);
    }

    async remove(appId: string, environmentId: string): Promise<void> {
        const touched = await turns.run(appId, async () => {
            const poolers = await dataAccess.client.replica.findMany({
                where: { appId, ...POOLER },
                select: { id: true, serverId: true },
            });
            await dataAccess.client.replica.deleteMany({ where: { id: { in: poolers.map(({ id }) => id) } } });
            return poolers.map(({ serverId }) => serverId);
        });
        await this.publish(touched, environmentId);
    }

    /**
     * Before a pooled database restarts or moves, its queries wait at the pooler instead of failing (`HOLD_COMMAND`).
     * One that cannot hold them must not keep the database from it.
     */
    async holdQueries(appIds: string[]): Promise<void> {
        const poolers = await dataAccess.client.replica.findMany({
            where: { appId: { in: appIds }, ...POOLER, desiredState: "RUN", ready: true },
            select: { id: true, appId: true, environmentId: true, serverId: true },
        });
        await Promise.all(
            poolers.map(async ({ id, ...pooler }) => {
                try {
                    const held = await runtimeClient.runInContainer(
                        { ...pooler, replicaId: id },
                        HOLD_COMMAND,
                        HOLD_TIMEOUT_SECONDS,
                    );
                    if (held.failed) throw new Error(held.stderr || (held.exit.error ?? "The command failed."));
                } catch (error) {
                    console.warn(`[Pooler] App ${pooler.appId}'s pooler does not hold its queries.`, error);
                }
            }),
        );
    }

    async settle(appId: string, now = new Date()): Promise<void> {
        const result = await turns.run(appId, async () => {
            const poolers: PoolerRow[] = await dataAccess.client.replica.findMany({
                where: { appId, ...POOLER },
                orderBy: [{ createdAt: "desc" }, { id: "desc" }],
                select: { id: true, serverId: true, desiredState: true, ready: true, drainingAt: true },
            });
            const [newest, ...older] = poolers.filter(({ desiredState }) => desiredState === "RUN");
            if (!newest?.ready) return undefined;
            const draining = older.map(({ id }) => id);
            const drained = poolers.filter(
                ({ desiredState, drainingAt }) =>
                    desiredState !== "RUN" && (!drainingAt || now.getTime() - drainingAt.getTime() >= POOLER_DRAIN_MS),
            );
            if (draining.length === 0 && drained.length === 0) return undefined;
            await dataAccess.client.replica.updateMany({
                where: { id: { in: draining }, desiredState: "RUN" },
                data: { desiredState: "DRAIN", drainingAt: now },
            });
            await dataAccess.client.replica.deleteMany({ where: { id: { in: drained.map(({ id }) => id) } } });
            return [...older, ...drained].map(({ serverId }) => serverId);
        });
        if (!result) return;
        const app = await dataAccess.client.app.findUnique({ where: { id: appId }, select: { environmentId: true } });
        if (app) await this.publish(result, app.environmentId);
    }

    /**
     * Answers the pooled databases to reconcile: those without a running pooler of the current spec beside them. A
     * pooler a release changed the spec of is replaced at once, not at the App's next change, so it never stops a held
     * session the way its outdated spec does (drill 09 step 11).
     */
    async tidy(now = new Date()): Promise<string[]> {
        const [pooled, poolers] = await Promise.all([
            dataAccess.client.app.findMany({
                where: { appType: "POSTGRES", connectionPooling: true, deletionStatus: null },
                select: {
                    id: true,
                    replicaRows: { where: { role: "APP", desiredState: "RUN" }, select: { serverId: true } },
                },
            }),
            dataAccess.client.replica.findMany({
                where: POOLER,
                select: { appId: true, environmentId: true, serverId: true, desiredState: true, runtimeSpecHash: true },
            }),
        ]);
        const current = runtimeSpecHash(poolerSpec());
        const pooledIds = new Set(pooled.map(({ id }) => id));
        const abandoned = new Map(
            poolers
                .filter(({ appId }) => !pooledIds.has(appId))
                .map(({ appId, environmentId }) => [appId, environmentId]),
        );
        const failure = (appId: string) => `[Pooler] App ${appId}'s poolers were not tidied.`;
        await eachApart(
            [...abandoned],
            1,
            ([appId]) => failure(appId),
            ([appId, environmentId]) => this.remove(appId, environmentId),
        );
        const kept = new Set(poolers.flatMap(({ appId }) => (pooledIds.has(appId) ? [appId] : [])));
        await eachApart([...kept], 1, failure, (appId) => this.settle(appId, now));
        return pooled
            .filter(({ id, replicaRows }) => {
                const [database] = replicaRows;
                return (
                    !!database &&
                    !poolers.some(
                        (pooler) =>
                            pooler.appId === id &&
                            pooler.serverId === database.serverId &&
                            pooler.desiredState === "RUN" &&
                            pooler.runtimeSpecHash === current,
                    )
                );
            })
            .map(({ id }) => id);
    }

    private async place(app: AppExecutionModel, serverId: string): Promise<string[]> {
        const files = pgbouncerFiles(app.id, AppTemplateUtils.getDatabaseModelFromApp(app), app);
        const spec = poolerSpec();
        const configHash = poolerConfigHash(spec, files);
        const running = await dataAccess.client.replica.findFirst({
            where: { appId: app.id, ...POOLER, serverId, configHash, desiredState: "RUN" },
            select: { id: true },
        });
        if (running) return [];
        const id = newReplicaId();
        await dataAccess.client.replica.create({
            data: {
                id,
                appId: app.id,
                environmentId: app.environmentId,
                ...POOLER,
                serverId,
                runtimeSpecHash: await workloadDesiredService.keepSpec(spec),
                configHash,
            },
        });
        try {
            await sealedArtifactService.sealForReplica(id, serverId, poolerBundle(files));
        } catch (error) {
            // A pooler without its configuration would never run; the next reconcile starts it again.
            await dataAccess.client.replica.deleteMany({ where: { id } });
            throw error;
        }
        return [serverId];
    }

    private async publish(serverIds: string[], environmentId: string) {
        if (serverIds.length > 0) await workloadDesiredService.publish([...new Set(serverIds)]);
        await netConfigService.publishForEnvironment(environmentId);
    }
}

async function databaseServer(appId: string) {
    const database = await dataAccess.client.replica.findFirst({
        where: { appId, role: "APP", desiredState: "RUN" },
        orderBy: [{ ready: "desc" }, { createdAt: "desc" }],
        select: { serverId: true },
    });
    return database?.serverId;
}

const connectionPoolerService = new ConnectionPoolerService();
export default connectionPoolerService;
