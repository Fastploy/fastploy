import { setTimeout as sleep } from "node:timers/promises";
import * as z from "zod";
import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import {
    isHiddenPostgresExtension,
    managedExtensionField,
    POSTGRES_EXTENSION_COMMENTS,
    type PostgresExtensionModel,
    postgresExtensionLabel,
} from "@/shared/model/postgres-database.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import {
    catalogExtensionOf,
    enablingRestarts,
    POSTGRES_CATALOG_EXTENSIONS,
    preloadedLibraries,
    withRequiredExtensions,
} from "@/shared/postgres/postgres-catalog";
import dataAccess from "../adapters/db.client";
import appDeploymentService from "../deployments/app-deployment.service";
import workloadDesiredService from "../runtime/workload-desired.service";
import appService from "./app.service";
import appSourceOwnershipService from "./app-source-ownership.service";
import {
    type ManagedPostgres,
    managedPostgresOf,
    managedPostgresSpec,
    postgresExtensionImages,
} from "./managed-postgres.utils";
import plannedExtensionService, { catalogNamesOf } from "./planned-extension.service";
import postgresExecService from "./postgres-exec.service";
import postgresImageMirrorService from "./postgres-image-mirror.service";
import { isManagedPostgresImage } from "./postgres-images";

const LIST_SQL = `SELECT COALESCE(json_agg(json_build_object(
    'name', e.name, 'defaultVersion', e.default_version, 'installedVersion', x.extversion,
    'schema', n.nspname, 'comment', COALESCE(e.comment, '')) ORDER BY e.name), '[]')
FROM pg_available_extensions e
LEFT JOIN pg_extension x ON x.extname = e.name
LEFT JOIN pg_namespace n ON n.oid = x.extnamespace`;

const DATABASES_SQL = "SELECT datname FROM pg_database WHERE datallowconn AND NOT datistemplate ORDER BY datname";

const MOUNT_TIMEOUT_MS = 120_000;
const RESTART_TIMEOUT_MS = 300_000;
const POLL_MS = 2_000;

const listedExtensions = z.array(
    z.object({
        name: z.string(),
        defaultVersion: z.string(),
        installedVersion: z
            .string()
            .nullish()
            .transform((value) => value ?? undefined),
        schema: z
            .string()
            .nullish()
            .transform((value) => value ?? undefined),
        comment: z.string(),
    }),
);

async function runningDeployment(appId: string) {
    const rollouts = await dataAccess.client.rollout.findMany({
        where: { appId, OR: [{ acceptedAt: { not: null } }, { endedAt: null }] },
        orderBy: { startedAt: "desc" },
        select: {
            endedAt: true,
            acceptedAt: true,
            deployment: { select: { id: true, postgresExtensions: true } },
        },
    });
    if (rollouts.some(({ endedAt, acceptedAt }) => !endedAt && !acceptedAt))
        throw new ServiceException("The database is deploying. Try again once the deployment finished.");
    const running = rollouts.find(({ acceptedAt }) => acceptedAt);
    if (!running) throw new ServiceException("Deploy the database first.");
    return running.deployment;
}

/** Mounting a catalog extension needs no restart, except one PostgreSQL has to preload (pg_cron, pgaudit). */
class PostgresExtensionService {
    /** Before the first deploy, what the database can start with; none for an image that isn't Fastploy's. */
    async list(appId: string): Promise<PostgresExtensionModel[]> {
        const app = await appService.getExtendedForExecution(appId);
        if (await plannedExtensionService.neverRan(appId))
            return this.managed(app) ? plannedExtensionService.list(appId) : [];
        const [offered, waiting] = await Promise.all([this.listRunning(app), plannedExtensionService.waiting(appId)]);
        return offered.map((extension) => {
            const problem = waiting.get(extension.name);
            if (problem === undefined || extension.installedVersion) return extension;
            return { ...extension, waiting: true, ...(problem && { problem }) };
        });
    }

    private async listRunning(app: AppExecutionModel): Promise<PostgresExtensionModel[]> {
        const available = listedExtensions
            .parse(JSON.parse(await this.run(app, LIST_SQL)))
            .filter(({ name }) => !isHiddenPostgresExtension(name));
        const postgres = this.managed(app);
        if (!postgres) return available;
        const mounted = (await runningDeployment(app.id).catch(() => undefined))?.postgresExtensions ?? [];
        const offered = new Set(available.map(({ name }) => name));
        // PostGIS's other extensions appear once it is mounted.
        const notMounted = POSTGRES_CATALOG_EXTENSIONS.map(({ sql }) => sql[0])
            .filter((name) => !offered.has(name))
            .map((name) => ({ name, defaultVersion: "", comment: POSTGRES_EXTENSION_COMMENTS[name] ?? "" }));
        return [...available, ...notMounted]
            .map((extension) => ({ ...extension, ...this.restartNote(extension, mounted) }))
            .sort((a, b) => a.name.localeCompare(b.name));
    }

    /**
     * CASCADE installs what the extension needs, such as cube for earthdistance. Before the first deploy it is a
     * choice the database starts with.
     */
    async install(appId: string, name: string): Promise<void> {
        const app = await appService.getExtendedForExecution(appId);
        if (await plannedExtensionService.neverRan(appId)) {
            if (!this.managed(app))
                throw new ServiceException("Deploy the database first: its own image decides which extensions it has.");
            return plannedExtensionService.choose(appId, name);
        }
        const catalog = catalogExtensionOf(name);
        const postgres = this.managed(app);
        if (catalog && postgres) await this.mount(app, postgres, catalog.name);
        else if (!(await this.listRunning(app)).some((item) => item.name === name))
            throw new ServiceException(`This database's image doesn't include ${name}.`);
        await this.run(app, `CREATE EXTENSION IF NOT EXISTS "${name}" CASCADE`, name);
        await plannedExtensionService.settle(appId, name);
    }

    /**
     * Without CASCADE: PostgreSQL refuses while anything still uses the extension. One that fastploy.yaml lists stays;
     * only the file removes it.
     */
    async remove(appId: string, name: string): Promise<void> {
        await appSourceOwnershipService.assertUnmanaged(dataAccess.client, appId, [managedExtensionField(name)]);
        if (await plannedExtensionService.neverRan(appId)) return plannedExtensionService.leaveOut(appId, name);
        const app = await appService.getExtendedForExecution(appId);
        await plannedExtensionService.settle(appId, name);
        await this.run(app, `DROP EXTENSION IF EXISTS "${name}"`, name);
        const catalog = catalogExtensionOf(name);
        if (catalog && this.managed(app)) await this.unmountUnused(app);
    }

    async enableAtNextDeploy(appId: string, names: string[]): Promise<void> {
        const wanted = catalogNamesOf(names);
        if (wanted.length === 0) return;
        const app = await dataAccess.client.app.findUniqueOrThrow({
            where: { id: appId },
            select: { postgresExtensions: true },
        });
        await dataAccess.client.app.update({
            where: { id: appId },
            data: { postgresExtensions: withRequiredExtensions([...app.postgresExtensions, ...wanted]) },
        });
    }

    /**
     * So the extensions its data uses come back with it. The restore holds the database, so this takes only the App's
     * lock.
     */
    async mountForRestore(appId: string, names: string[]): Promise<void> {
        const app = await appService.getExtendedForExecution(appId);
        const postgres = this.managed(app);
        if (!postgres) return;
        for (const name of withRequiredExtensions(names))
            await this.mount(app, postgres, name, (operation) => appDeploymentService.withAppLock(app.id, operation));
    }

    private managed(app: AppExecutionModel): ManagedPostgres | undefined {
        return isManagedPostgresImage(app.containerImageSource) ? managedPostgresOf(app) : undefined;
    }

    private restartNote(extension: PostgresExtensionModel, mounted: string[]) {
        const catalog = catalogExtensionOf(extension.name);
        if (!catalog || extension.installedVersion) return {};
        return { restarts: enablingRestarts(catalog.name, mounted) };
    }

    /** One that needs preloading also changes the server settings, so the Agent restarts the container with them. */
    private async mount(
        app: AppExecutionModel,
        postgres: ManagedPostgres,
        name: string,
        hold: <T>(operation: () => Promise<T>) => Promise<T> = (operation) =>
            appDeploymentService.withMutableApp(app.id, operation),
    ) {
        // Its Servers pull the extension's images from the Compute's registry, which gets them first.
        await postgresImageMirrorService.ensure(
            app.environment.computeId,
            postgresExtensionImages({ ...postgres, extensions: withRequiredExtensions([name]) }),
        );
        // So a deploy or another extension never changes the spec in between.
        const mounted = await hold(async () => {
            const deployment = await runningDeployment(app.id);
            const running = deployment.postgresExtensions;
            const added = withRequiredExtensions([name]).filter((item) => !running.includes(item));
            if (added.length === 0) return undefined;
            const extensions = withRequiredExtensions([...running, ...added]);
            await this.enableAtNextDeploy(app.id, added);
            const spec = await workloadDesiredService.specOf(deployment.id);
            if (!spec) throw new ServiceException("Deploy the database first.");
            await workloadDesiredService.saveSpec(
                deployment.id,
                managedPostgresSpec(spec, { ...postgres, extensions }),
            );
            await dataAccess.client.appDeployment.update({
                where: { id: deployment.id },
                data: { postgresExtensions: extensions },
            });
            const replicas = await dataAccess.client.replica.findMany({
                where: { deploymentId: deployment.id },
                select: { serverId: true },
            });
            workloadDesiredService.publish(replicas.map(({ serverId }) => serverId));
            return { extensions, restarts: enablingRestarts(name, running) };
        });
        if (mounted) await this.waitUntilOffered(app, name, preloadedLibraries(mounted.extensions), mounted.restarts);
    }

    private async waitUntilOffered(app: AppExecutionModel, name: string, preloads: string[], restarts: boolean) {
        const deadline = Date.now() + (restarts ? RESTART_TIMEOUT_MS : MOUNT_TIMEOUT_MS);
        const sql = `SELECT (SELECT count(*) FROM pg_available_extensions WHERE name = '${name}') || ' ' || current_setting('shared_preload_libraries')`;
        for (;;) {
            const answer = await postgresExecService.run(app, sql).catch(() => undefined);
            const [count, loaded = ""] = answer?.split(" ") ?? [];
            if (count === "1" && preloads.every((library) => loaded.split(",").includes(library))) return;
            if (Date.now() > deadline)
                throw new ServiceException(
                    `PostgreSQL does not offer ${postgresExtensionLabel(name)} yet. Check the database's logs, then try again.`,
                );
            await sleep(POLL_MS);
        }
    }

    /** Unmounting waits for the next deployment, so nothing running loses a library. */
    private async unmountUnused(app: AppExecutionModel) {
        const installed = new Set<string>();
        try {
            const databases = (await postgresExecService.run(app, DATABASES_SQL)).split("\n").filter(Boolean);
            for (const database of databases) {
                const names = await postgresExecService.run(app, "SELECT extname FROM pg_extension", database);
                for (const name of names.split("\n")) installed.add(name);
            }
        } catch (error) {
            // A database the App's user cannot read may use any of them, so they all stay.
            console.warn(`Kept the extensions of App ${app.id} mounted: not every database could be read.`, error);
            return;
        }
        const used = POSTGRES_CATALOG_EXTENSIONS.filter(({ sql }) => sql.some((name) => installed.has(name)));
        const kept = withRequiredExtensions(used.map(({ name }) => name));
        await dataAccess.client.app.update({ where: { id: app.id }, data: { postgresExtensions: kept } });
    }

    private async run(app: AppExecutionModel, sql: string, extension?: string): Promise<string> {
        try {
            return await postgresExecService.run(app, sql);
        } catch (error) {
            throw this.explain(error, extension);
        }
    }

    private explain(error: unknown, extension?: string): Error {
        if (error instanceof ServiceException) return error;
        const message = error instanceof Error ? error.message : "";
        const label = extension ? postgresExtensionLabel(extension) : "this extension";
        if (/depend on it/.test(message))
            return new ServiceException(`Tables, indexes, or functions still use ${label}. Remove them first.`);
        const detail = /ERROR:\s+(.+)/.exec(message)?.[1];
        if (detail) return new ServiceException(`PostgreSQL refused: ${detail}`);
        console.error("PostgreSQL extension command failed", error);
        return new ServiceException("Fastploy could not reach PostgreSQL. Check that the database is running.");
    }
}

const postgresExtensionService = new PostgresExtensionService();
export default postgresExtensionService;
