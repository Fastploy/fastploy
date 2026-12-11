import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { type SealedBundle, sealedBundleZodModel } from "@/shared/agent-protocol/v1/artifacts";
import dataAccess from "../adapters/db.client";
import { AgeRecipientUtils } from "../compute/age-recipient.utils";
import { AgeSealUtils } from "../compute/age-seal.utils";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** A task's own bundles are kept with the task. */
type Owner = { deploymentId: string } | { replicaId: string };

const isUniqueViolation = (error: unknown) =>
    error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";

/**
 * Kept as sealed so the hash a workloads document names keeps naming the same bytes. Fastploy never opens them; neither
 * Cloudflare nor the gateway sees them in plain text.
 */
class SealedArtifactService {
    /** One that joins later gets its own from `DeploymentSealingService`. */
    async sealDeployment(deploymentId: string, computeId: string, bundle: SealedBundle) {
        const servers = await dataAccess.client.computeNode.findMany({
            where: { computeId, sealingPublicKey: { not: null }, revokedAt: null },
            select: { id: true },
        });
        const hashes = new Map<string, string>();
        for (const { id } of servers) hashes.set(id, await this.sealForServer(deploymentId, id, bundle));
        return hashes;
    }

    async sealForServer(deploymentId: string, serverId: string, bundle: SealedBundle): Promise<string> {
        return this.keep({ deploymentId }, serverId, bundle);
    }

    async sealForReplica(replicaId: string, serverId: string, bundle: SealedBundle): Promise<string> {
        return this.keep({ replicaId }, serverId, bundle);
    }

    private async keep(owner: Owner, serverId: string, bundle: SealedBundle): Promise<string> {
        const kept = await this.keptHash(owner, serverId);
        if (kept) return kept;
        const { hash, sealed } = await this.seal(serverId, bundle);
        try {
            await dataAccess.client.sealedArtifact.create({ data: { hash, serverId, ...owner, sealed } });
            return hash;
        } catch (error) {
            // Another instance sealed the same bundle to the same Server first: its artifact stands.
            const winner = isUniqueViolation(error) ? await this.keptHash(owner, serverId) : undefined;
            if (!winner) throw error;
            return winner;
        }
    }

    /** A task's own bundle is kept with its task and goes when the task's row goes. */
    async seal(serverId: string, bundle: SealedBundle) {
        const { sealingPublicKey } = await dataAccess.client.computeNode.findUniqueOrThrow({
            where: { id: serverId },
            select: { sealingPublicKey: true },
        });
        if (!sealingPublicKey || !AgeRecipientUtils.isValid(sealingPublicKey))
            throw new Error("This Server has no sealing key, so nothing can be sealed to it.");
        const plaintext = Buffer.from(JSON.stringify(sealedBundleZodModel.parse(bundle)));
        const sealed = AgeSealUtils.seal(sealingPublicKey, plaintext);
        return { hash: sha256(sealed), sealed: new Uint8Array(sealed) };
    }

    /** Undefined unless it is the Server's own. */
    async artifactFor(serverId: string, hash: string): Promise<Uint8Array | undefined> {
        const artifact = await dataAccess.client.sealedArtifact.findUnique({
            where: { hash },
            select: { serverId: true, sealed: true },
        });
        return artifact?.serverId === serverId ? artifact.sealed : undefined;
    }

    private async keptHash(owner: Owner, serverId: string) {
        const kept = await dataAccess.client.sealedArtifact.findFirst({
            where: { ...owner, serverId },
            select: { hash: true },
        });
        return kept?.hash;
    }
}

const sealedArtifactService = new SealedArtifactService();
export default sealedArtifactService;
