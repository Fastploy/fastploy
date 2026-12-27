import { CatchUtils } from "@/shared/utils/catch.utils";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import { RegistryNotReadyError } from "../adapters/registry-api.adapter";
import registryService from "../builds/registry.service";
import appDeploymentService from "../deployments/app-deployment.service";
import { POSTGRES_REGISTRY_REPOSITORY, postgresImages, postgresImagesRevision } from "./postgres-images";

const COMPUTE_CONCURRENCY = 4;

/** Copied from ghcr.io by digest, the only place the control plane reads them from. */
class PostgresImageMirrorService {
    private readonly copyingInto = new Set<string>();

    async ensure(computeId: string, images: string[]): Promise<void> {
        await registryService.mirror(computeId, images, POSTGRES_REGISTRY_REPOSITORY);
    }

    /**
     * In the registry's turn, which its cleanup holds: once that cleanup sees this Deployment open, it deletes none of
     * these images. A registry that is starting counts as without them, since the copy waits for it.
     */
    async copied(computeId: string, images: string[]): Promise<boolean> {
        return registryService
            .takeTurn(computeId, () => registryService.holds(computeId, images, POSTGRES_REGISTRY_REPOSITORY))
            .catch((error: unknown) => {
                if (error instanceof RegistryNotReadyError) return false;
                throw error;
            });
    }

    /** Copies them in the background when the registry lacks one, once at a time for each Compute in this process. */
    async copiedOrCopying(computeId: string, images: string[]): Promise<boolean> {
        if (await this.copied(computeId, images)) return true;
        if (!this.copyingInto.has(computeId)) {
            this.copyingInto.add(computeId);
            CatchUtils.detach(
                this.ensure(computeId, images).finally(() => this.copyingInto.delete(computeId)),
                `[Registry] Copying PostgreSQL images into ${computeId}'s registry`,
            );
        }
        return false;
    }

    /**
     * So a Deployment rarely waits for a copy. Image by image, each in its own turn of the Compute's registry: a
     * Deployment waiting for its own images takes the next turn, and the next run copies the rest.
     */
    async ensureAll(): Promise<void> {
        const revision = postgresImagesRevision();
        const computes = await dataAccess.client.compute.findMany({
            where: {
                status: { notIn: ["DECOMMISSIONING", "UNREACHABLE"] },
                credentials: { some: { consumer: "REGISTRY", encryptedCredential: { not: null } } },
                OR: [{ postgresImagesMirrored: null }, { postgresImagesMirrored: { not: revision } }],
            },
            select: { id: true },
        });
        await mapConcurrent(computes, COMPUTE_CONCURRENCY, async ({ id }) => {
            try {
                for (const image of postgresImages()) {
                    if (await appDeploymentService.awaitsImageCopy(id)) return;
                    await this.ensure(id, [image]);
                }
                await dataAccess.client.compute.update({ where: { id }, data: { postgresImagesMirrored: revision } });
            } catch (error) {
                console.warn(`[Registry] The PostgreSQL images were not copied into ${id}'s registry yet.`, error);
            }
        });
    }
}

const postgresImageMirrorService = new PostgresImageMirrorService();
export default postgresImageMirrorService;
