import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import { COMPUTE_REGISTRY, COMPUTE_REGISTRY_SHARED, resolveImageReference } from "@/shared/utils/registry-host.utils";
import containerRegistryAdapter from "../adapters/container-registry.adapter";
import dataAccess from "../adapters/db.client";
import { RegistryApiAdapter, RegistryNotReadyError } from "../adapters/registry-api.adapter";
import { POSTGRES_REGISTRY_REPOSITORY, postgresImages } from "../apps/postgres-images";
import computeRegistryService from "../compute/compute-registry.service";
import { gatewayKey } from "../compute/gateway-key.utils";
import { CryptoUtils } from "../utils/crypto.utils";
import { KeyedQueue } from "../utils/keyed-queue.utils";
import { adminAuthorization, pullCredential } from "../utils/registry-credentials.utils";
import { copyImageInto, copyTag } from "./image-copy.utils";

/** No copy runs while the registry starts or collects garbage, which takes a few minutes; one that waits tries again. */
export class ImageStorageBusyException extends ServiceException {
    constructor() {
        super("The Compute's image storage is starting or freeing space, which takes a few minutes. Try again then.");
        this.name = ImageStorageBusyException.name;
    }
}

/** A later deploy of the same build reuses them. */
const KEPT_IMAGES = 5;
const OPEN_DEPLOYMENTS = ["PENDING", "BUILDING", "DEPLOYING"];
const CACHE_TAG = "buildcache";

/**
 * Each Compute's registry takes one change at a time: starting a build, reusing an App's image, and cleaning up. A cleanup
 * deletes tags a build may not have recorded yet, so no build starts during one. The API and the worker both make
 * these changes, so each turn holds a PostgreSQL advisory lock as well.
 */
const turns = new KeyedQueue("fastploy:registry");
/** Repositories cleaned at once; each already sends several registry requests at a time. */
const REPOSITORY_CONCURRENCY = 2;
/** Computes whose registries are cleaned up at once; each cleanup talks to its own registry. */
const COMPUTE_CONCURRENCY = 4;
/** An image a build made, which its Deployments run, copy and roll back to by its digest: a tag alone proves nothing. */
export type BuiltImage = { tag: string; digest: string };

/**
 * Its open deployments and KEPT_IMAGES newest live ones, which a later deployment of the same commit and fingerprint
 * reuses, each fingerprint's layer cache, and the App's own cache. An App that no longer exists needs none.
 */
async function imagesInUse(appIds: string[]) {
    const [apps, deployments] = await Promise.all([
        dataAccess.client.app.findMany({ where: { id: { in: appIds } }, select: { id: true } }),
        dataAccess.client.appDeployment.findMany({
            where: {
                appId: { in: appIds },
                buildJobName: { not: null },
                status: { in: [...OPEN_DEPLOYMENTS, "APPLIED"] },
            },
            orderBy: { sequence: "desc" },
            select: { appId: true, buildJobName: true, buildFingerprint: true, status: true },
        }),
    ]);
    const inUse = new Map(apps.map(({ id }) => [id, new Set<string>([CACHE_TAG])]));
    const live = new Map<string, number>();
    for (const { appId, buildJobName, buildFingerprint, status } of deployments) {
        const tags = inUse.get(appId);
        if (!tags || !buildJobName || tags.has(buildJobName)) continue;
        if (status === "APPLIED") {
            if ((live.get(appId) ?? 0) >= KEPT_IMAGES) continue;
            live.set(appId, (live.get(appId) ?? 0) + 1);
        }
        tags.add(buildJobName);
        // A Dockerfile build that reads variables caches its layers under its fingerprint.
        if (buildFingerprint) tags.add(`${CACHE_TAG}-${buildFingerprint}`);
    }
    return inUse;
}

/** A rollout another deploy replaced is not live in Fastploy's records, yet may be what runs. */
async function imagesRunning(computeId: string) {
    const [replicas, tasks] = await Promise.all([
        dataAccess.client.replica.findMany({
            where: {
                server: { computeId },
                desiredState: { not: "STOP" },
                deployment: { buildJobName: { not: null } },
            },
            select: { deployment: { select: { appId: true, buildJobName: true } } },
        }),
        tasksRunning(computeId),
    ]);
    const running = new Map<string, Set<string>>();
    for (const deployment of [...replicas.map((replica) => replica.deployment), ...tasks]) {
        if (!deployment?.buildJobName) continue;
        const tags = running.get(deployment.appId) ?? new Set<string>();
        tags.add(deployment.buildJobName);
        running.set(deployment.appId, tags);
    }
    return running;
}

/**
 * A command or Cron job run keeps the image of the Deployment it started on, which may be older than every kept one.
 * Its task names the image by digest, so the build that pushed that digest gives the tag.
 */
async function tasksRunning(computeId: string) {
    const tasks = await dataAccess.client.task.findMany({
        where: { server: { computeId }, state: { in: ["PENDING", "RUNNING"] }, appId: { not: null } },
        select: { appId: true, payload: true },
    });
    const digests = tasks.flatMap(({ payload }) => {
        const image = (payload as { spec?: { image?: string } } | null)?.spec?.image ?? "";
        const digest = image.startsWith(`${COMPUTE_REGISTRY}/`) ? image.split("@")[1] : undefined;
        return digest ? [digest] : [];
    });
    if (digests.length === 0) return [];
    return dataAccess.client.appDeployment.findMany({
        where: {
            appId: { in: [...new Set(tasks.flatMap(({ appId }) => (appId ? [appId] : [])))] },
            buildDigest: { in: [...new Set(digests)] },
            buildJobName: { not: null },
        },
        select: { appId: true, buildJobName: true },
    });
}

/** How a runtime spec names a PostgreSQL image's copy: `registry.fastploy.internal/fastploy/postgres:18.6@sha256:…`. */
const POSTGRES_COPY = new RegExp(
    `${COMPUTE_REGISTRY.replaceAll(".", "\\.")}/${POSTGRES_REGISTRY_REPOSITORY}(?::[\\w.-]+)?@(sha256:[a-f0-9]{64})`,
    "g",
);

const postgresDigestsOf = (encryptedSpec: string) =>
    Array.from(CryptoUtils.decrypt(encryptedSpec).matchAll(POSTGRES_COPY), ([, digest]) => digest);

/**
 * The tags of this release's PostgreSQL images, of those the Compute's Replicas run, which a Server pulls again to
 * start one elsewhere, and of those each App's live Deployment names, which a stopped database starts on again without
 * a copy. Undefined while a Deployment of the Compute is open, since one rolling back copies an earlier release's
 * images before any Replica names them, or while the release names none.
 */
async function postgresCopiesInUse(computeId: string) {
    const configured = process.env.FP_POSTGRES_IMAGES?.trim() ? postgresImages() : [];
    if (configured.length === 0) return undefined;
    const runtimeSpec = { select: { specHash: true, encryptedSpec: true } };
    const [open, replicas, live] = await Promise.all([
        dataAccess.client.appDeployment.findFirst({
            where: { status: { in: OPEN_DEPLOYMENTS }, app: { environment: { computeId } } },
            select: { id: true },
        }),
        dataAccess.client.replica.findMany({
            where: { server: { computeId } },
            select: { runtimeSpec, deployment: { select: { runtimeSpec } } },
        }),
        dataAccess.client.appDeployment.findMany({
            where: { status: "APPLIED", runtimeSpecHash: { not: null }, app: { environment: { computeId } } },
            distinct: ["appId"],
            orderBy: [{ appId: "asc" }, { sequence: "desc" }],
            select: { runtimeSpec },
        }),
    ]);
    if (open) return undefined;
    const specs = new Map(
        [
            ...replicas.flatMap(({ runtimeSpec, deployment }) => [runtimeSpec, deployment?.runtimeSpec]),
            ...live.map(({ runtimeSpec }) => runtimeSpec),
        ].flatMap((spec) => (spec ? [[spec.specHash, spec.encryptedSpec] as const] : [])),
    );
    const digests = configured.map((image) => image.split("@")[1] ?? "");
    for (const spec of specs.values()) digests.push(...postgresDigestsOf(spec));
    return new Set(digests.map(copyTag));
}

/**
 * The shared ones (`fastploy/…`) hold Fastploy's own images, which every Compute keeps while a Deployment may name
 * them, so cleanups and purges leave them.
 */
async function appRepositories(registry: RegistryApiAdapter) {
    return (await registry.getAllImages()).filter(
        (repository) => !repository.startsWith(`${COMPUTE_REGISTRY_SHARED}/`),
    );
}

class RegistryService {
    takeTurn<T>(computeId: string, task: () => Promise<T>): Promise<T> {
        return turns.run(computeId, task);
    }

    /**
     * Their layers stay until the hourly cleanup's collection frees them. Needs no turn: a build pushes only to its own
     * App's repository. An unreachable registry holds no deletion up: the hourly cleanup removes repositories of Apps
     * that no longer exist.
     */
    async purgeAppImages(computeId: string, appId: string) {
        try {
            const registry = await this.registryOf(computeId);
            if (!registry) return 0;
            const tags = await registry.listTagsForImage(appId);
            return tags.length === 0 ? 0 : await registry.deleteImages(appId, tags);
        } catch (error) {
            console.warn(`[Registry] App ${appId}'s images are left to the hourly cleanup.`, error);
            return 0;
        }
    }

    /** Returns the size of the deleted images; the registry collects their layers as soon as no build runs. */
    async purgeRegistryImages(computeId: string) {
        return this.takeTurn(computeId, async () => {
            const registry = await this.registryOf(computeId);
            if (!registry) return 0;
            const sizes = await mapConcurrent(await appRepositories(registry), REPOSITORY_CONCURRENCY, (repository) =>
                registry.deleteRepository(repository),
            );
            await this.requestCollection(computeId);
            return sizes.reduce((total, size) => total + size, 0);
        });
    }

    /**
     * Nothing changes while a build runs, since its image may not be recorded on its deployment yet, and no build
     * starts meanwhile. Undefined when there is no registry or a build runs.
     */
    async pruneImages(computeId: string) {
        return this.takeTurn(computeId, async () => {
            if (await computeRegistryService.building(computeId)) {
                console.log(`[Registry] Skipped the cleanup of ${computeId}'s registry while a build runs.`);
                return undefined;
            }
            const registry = await this.registryOf(computeId);
            if (!registry) return undefined;
            const repositories = await appRepositories(registry);
            const [inUse, running] = await Promise.all([imagesInUse(repositories), imagesRunning(computeId)]);
            const freed = await mapConcurrent(repositories, REPOSITORY_CONCURRENCY, async (repository) => {
                const builds = inUse.get(repository);
                const runs = running.get(repository) ?? new Set<string>();
                if (!builds && runs.size === 0) return registry.deleteRepository(repository);
                const tags = await registry.listTagsForImage(repository);
                const keep = tags.filter((tag) => builds?.has(tag) || runs.has(tag));
                const unused = tags.filter((tag) => !keep.includes(tag));
                return unused.length > 0 ? registry.deleteImages(repository, unused, keep) : 0;
            });
            const postgres = await this.prunePostgresCopies(registry, computeId).catch((error: unknown) => {
                console.warn(
                    `[Registry] The PostgreSQL images in ${computeId}'s registry are left to the next cleanup.`,
                    error,
                );
                return 0;
            });
            // Collecting also frees the caches newer builds replaced, which no tag names any more.
            await this.requestCollection(computeId);
            return freed.reduce((total, size) => total + size, postgres);
        });
    }

    /**
     * Each release copies its PostgreSQL images into `fastploy/postgres`, tagged by digest. Garbage collection reads
     * every tag for each manifest it keeps, so the copies earlier releases left slowed it with each release until it
     * no longer finished. Only the copies in use stay; a Deployment copies what it runs again before it starts. Left
     * to a later cleanup while an image is copied, which may name a manifest an unused copy shares.
     */
    private async prunePostgresCopies(registry: RegistryApiAdapter, computeId: string) {
        let freed = 0;
        await computeRegistryService.unlessCopying(computeId, async () => {
            const inUse = await postgresCopiesInUse(computeId);
            if (!inUse) return;
            const tags = await registry.listTagsForImage(POSTGRES_REGISTRY_REPOSITORY);
            const unused = tags.filter((tag) => !inUse.has(tag));
            if (unused.length === 0) return;
            const keep = tags.filter((tag) => inUse.has(tag));
            freed = await registry.deleteImages(POSTGRES_REGISTRY_REPOSITORY, unused, keep);
            console.log(
                `[Registry] Deleted ${unused.length} PostgreSQL images earlier releases left in ${computeId}'s registry.`,
            );
        });
        return freed;
    }

    /** Left to a later cleanup while an image is copied: builds wait for a collection, which would wait for the copy. */
    private async requestCollection(computeId: string) {
        if (!(await computeRegistryService.copying(computeId)))
            await computeRegistryService.requestCollection(computeId);
    }

    async pruneAll(): Promise<void> {
        const computes = await dataAccess.client.compute.findMany({
            where: {
                status: { notIn: ["DECOMMISSIONING", "UNREACHABLE"] },
                credentials: { some: { consumer: "REGISTRY", encryptedCredential: { not: null } } },
            },
            select: { id: true },
        });
        await mapConcurrent(computes, COMPUTE_CONCURRENCY, async ({ id }) => {
            try {
                const freed = await this.pruneImages(id);
                if (freed) console.log(`[Registry] Freed ${freed} bytes of images in ${id}'s registry.`);
            } catch (error) {
                console.warn(`[Registry] Cleanup failed for ${id}.`, error);
            }
        });
    }

    /** Whether its tag still names that very image: garbage collection deletes an image no tag names. */
    async holdsBuild(computeId: string, appId: string, { tag, digest }: BuiltImage) {
        const registry = await this.requireRegistry(computeId);
        return (await registry.digestOf(appId, tag)) === digest;
    }

    /** A build that starts again makes its tag again, which the registry takes once. */
    async forgetAttempt(computeId: string, appId: string, tag: string) {
        const registry = await this.requireRegistry(computeId);
        await registry.removeTag(appId, tag);
    }

    /**
     * So registry cleanup, deleting either App and rollbacks treat it as this App's own image. Call it in the
     * Compute's turn: a collection would delete layers mounted before the manifest that names them.
     */
    async copyImage(
        computeId: string,
        source: { appId: string; digest: string },
        target: { appId: string; tag: string },
    ) {
        const registry = await this.requireRegistry(computeId);
        await registry.copyImage(source.appId, source.digest, target.appId, target.tag);
    }

    /**
     * An image the repository holds already is skipped. It ends only once a layer stands still, so it holds no turn,
     * which builds would wait for. Never while the registry collects garbage, which would delete
     * blobs uploaded before the manifest that names them; images it holds already need no upload, and a collection
     * keeps every tagged one.
     */
    async mirror(computeId: string, images: string[], repository: string) {
        if (!repository.startsWith(`${COMPUTE_REGISTRY_SHARED}/`))
            throw new Error(`${repository} is not a shared repository.`);
        await this.mirrorOnce(computeId, images, repository).catch((error: unknown) => {
            throw error instanceof RegistryNotReadyError ? new ImageStorageBusyException() : error;
        });
    }

    private async mirrorOnce(computeId: string, images: string[], repository: string) {
        await computeRegistryService.whileCopying(computeId, async (lost) => {
            if (await computeRegistryService.collecting(computeId)) {
                if (await this.holds(computeId, images, repository)) return;
                throw new ImageStorageBusyException();
            }
            const registry = await this.requireRegistry(computeId);
            for (const image of images) {
                lost.throwIfAborted();
                await copyImageInto(registry, repository, containerRegistryAdapter.reader(image), image);
            }
        });
    }

    /** A copy's tag is written last, after every blob and manifest it names, so one found is complete. */
    async holds(computeId: string, images: string[], repository: string) {
        const registry = await this.requireRegistry(computeId);
        for (const image of images) {
            const { digest } = resolveImageReference(image);
            if (!digest) throw new Error(`${image} is not pinned to a digest.`);
            if (!(await registry.has(repository, "manifests", copyTag(digest)))) return false;
        }
        return true;
    }

    /** Whether an App's live Deployment runs these PostgreSQL images: its Server holds them, and cleanups keep them. */
    async liveDeploymentRuns(appId: string, images: string[]) {
        const live = await dataAccess.client.appDeployment.findFirst({
            where: { appId, status: "APPLIED", runtimeSpecHash: { not: null } },
            orderBy: { sequence: "desc" },
            select: { runtimeSpec: { select: { encryptedSpec: true } } },
        });
        const running = new Set(live?.runtimeSpec ? postgresDigestsOf(live.runtimeSpec.encryptedSpec) : []);
        return images.every((image) => running.has(resolveImageReference(image).digest ?? ""));
    }

    async registryHostOf(computeId: string) {
        const compute = await dataAccess.client.compute.findUniqueOrThrow({
            where: { id: computeId },
            select: { registryHost: true },
        });
        const registryHost = compute.registryHost?.trim();
        if (!registryHost) {
            throw new ServiceException("This Compute can't run built images yet. Try again in a minute.");
        }
        return registryHost;
    }

    /** Named on the registry's name every Server maps to its address. */
    imageOf(appId: string, digest: string) {
        return `${COMPUTE_REGISTRY}/${appId}@${digest}`;
    }

    async pullCredential(computeId: string) {
        return pullCredential(await computeRegistryService.key(computeId));
    }

    private async requireRegistry(computeId: string) {
        const registry = await this.registryOf(computeId);
        if (!registry) throw new ServiceException("This Compute has no image storage yet. Try again in a minute.");
        return registry;
    }

    private async registryOf(computeId: string) {
        const server = await computeRegistryService.server(computeId);
        if (!server) return undefined;
        if (!server.gatewayUrl)
            throw new ServiceException(
                "The Server that runs this Compute's image storage is not connected to Fastploy right now.",
            );
        const key = gatewayKey();
        if (!key) throw new ServiceException("Fastploy cannot reach Servers: FP_AGENT_GATEWAY_KEY is not set.");
        return new RegistryApiAdapter({
            url: `${server.gatewayUrl}/server/${server.id}/agent/v1/system/registry/`,
            gatewayKey: key,
            adminAuthorization: adminAuthorization(await computeRegistryService.key(computeId)),
        });
    }
}

const registryService = new RegistryService();
export default registryService;
