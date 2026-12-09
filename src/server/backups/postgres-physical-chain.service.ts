import type { Prisma } from "@prisma/client";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";

type PhysicalChainArtifact = Prisma.BackupArtifactGetPayload<{
    include: { run: { select: { policyId: true; organizationId: true; status: true } } };
}>;

class PostgresPhysicalChainService {
    async resolve(organizationId: string, artifactId: string): Promise<PhysicalChainArtifact[]> {
        const chain: PhysicalChainArtifact[] = [];
        const visited = new Set<string>();
        let currentId: string | null = artifactId;
        let policyId: string | undefined;
        while (currentId) {
            if (visited.has(currentId) || chain.length >= 100) {
                throw new ServiceException("This Backup is incomplete and can't be restored.");
            }
            visited.add(currentId);
            const artifact: PhysicalChainArtifact | null = await dataAccess.client.backupArtifact.findFirst({
                where: {
                    id: currentId,
                    deletedAt: null,
                    kind: { in: ["POSTGRES_PHYSICAL_FULL", "POSTGRES_PHYSICAL_INCREMENTAL"] },
                    run: { organizationId, status: "COMPLETED" },
                },
                include: { run: { select: { policyId: true, organizationId: true, status: true } } },
            });
            if (
                !artifact?.objectKey ||
                !artifact.completedAt ||
                !artifact.timelineId ||
                !artifact.walEnd ||
                !["ZSTD", "NONE"].includes(artifact.codec ?? "")
            ) {
                throw new ServiceException("This Backup is incomplete and can't be restored.");
            }
            policyId ??= artifact.run.policyId;
            if (artifact.run.policyId !== policyId)
                throw new ServiceException("This Backup is incomplete and can't be restored.");
            chain.push(artifact);
            currentId = artifact.parentArtifactId;
        }
        chain.reverse();
        if (chain[0]?.kind !== "POSTGRES_PHYSICAL_FULL") {
            throw new ServiceException("This Backup is incomplete and can't be restored.");
        }
        if (chain.slice(1).some((artifact) => artifact.kind !== "POSTGRES_PHYSICAL_INCREMENTAL")) {
            throw new ServiceException("This Backup is incomplete and can't be restored.");
        }
        return chain;
    }

    async resolveWithPolicy(organizationId: string, artifactId: string) {
        const chain = await this.resolve(organizationId, artifactId);
        const tip = chain.at(-1);
        const policy = tip
            ? await dataAccess.client.backupPolicy.findFirst({
                  where: { id: tip.run.policyId, organizationId, kind: "POSTGRES_PHYSICAL", deletedAt: null },
              })
            : null;
        return { chain, tip, policy };
    }
}

const postgresPhysicalChainService = new PostgresPhysicalChainService();
export default postgresPhysicalChainService;
