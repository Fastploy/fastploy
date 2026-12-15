import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import registryService from "../builds/registry.service";
import appDeploymentService from "../deployments/app-deployment.service";
import { POSTGRES_REGISTRY_REPOSITORY, postgresImages, postgresImagesRevision } from "./postgres-images";

const COMPUTE_CONCURRENCY = 4;

/** Copied from ghcr.io by digest, the only place the control plane reads them from. */
class PostgresImageMirrorService {
    async ensure(computeId: string, images: string[]): Promise<void> {
        await registryService.mirror(computeId, images, POSTGRES_REGISTRY_REPOSITORY);
    }

    /**
     * In the registry's turn, which its cleanup holds: once that cleanup sees this Deployment open, it deletes none of
     * these images.
     */
    async copied(computeId: string, images: string[]): Promise<boolean> {
        return registryService.takeTurn(computeId, () =>
            registryService.holds(computeId, images, POSTGRES_REGISTRY_REPOSITORY),
        );
    }

    /**
     * So a Deployment rarely waits for a copy. Image by image, each in its own turn of the Compute's registry: a
     * Deployment waiting for its own images takes the next turn, and the next run copies the rest.
     */
    async ensureAll(): Promise<void> {
        const revision = postgresImagesRevision();
        const computes = await dataAccess.client.compute.findMany({
            where: {
                generation: { gte: 2 },
                status: { not: "DECOMMISSIONING" },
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
