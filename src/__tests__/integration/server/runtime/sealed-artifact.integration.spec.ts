import { createHash, randomBytes } from "node:crypto";
import { protocolV1Fixture } from "@/__tests__/agent-protocol.utils";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import { AgeRecipientUtils } from "@/server/compute/age-recipient.utils";
import sealedArtifactService from "@/server/runtime/sealed-artifact.service";
import type { SealedBundle } from "@/shared/agent-protocol/v1/artifacts";

const { sealingKey } = protocolV1Fixture<{ identity: { sealingKey: string } }>("vectors/signatures.json").identity;
const bundle = protocolV1Fixture<SealedBundle>("sealed-bundle.json");
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

describe("sealed artifacts", () => {
    const ctx = createPrismaTestContext("sealed-artifact");

    async function seed() {
        const db = ctx.getDataAccess().client;
        const { organization, compute } = await createTestOrganizationAndCompute("sealed");
        const { project, environment } = await createTestProjectAndEnvironment("Sealed", organization.id, compute.id);
        await db.compute.update({ where: { id: compute.id }, data: { generation: 2 } });
        const server = (name: string, sealingPublicKey: string) =>
            db.computeNode.create({
                data: {
                    computeId: compute.id,
                    name,
                    generation: 2,
                    sealingPublicKey,
                    identityPublicKey: `ed25519:${name}`,
                },
            });
        const first = await server("server-1", sealingKey);
        const second = await server("server-2", AgeRecipientUtils.encode(randomBytes(32)));
        const app = await db.app.create({
            data: { name: "cache", projectId: project.id, environmentId: environment.id, sourceType: "CONTAINER" },
        });
        const deployment = await db.appDeployment.create({
            data: {
                id: crypto.randomUUID(),
                appId: app.id,
                encryptedApp: "unused",
                forceBuild: false,
                trigger: "deploy",
            },
        });
        return { compute, first, second, deployment };
    }

    it("seals a Deployment once to each Server and serves each artifact to its Server only", async () => {
        const { compute, first, second, deployment } = await seed();
        const hashes = await sealedArtifactService.sealDeployment(deployment.id, compute.id, bundle);
        expect([...hashes.keys()].sort()).toEqual([first.id, second.id].sort());
        expect(hashes.get(first.id)).not.toBe(hashes.get(second.id));
        const again = await sealedArtifactService.sealDeployment(deployment.id, compute.id, bundle);
        expect(again).toEqual(hashes);

        const hash = hashes.get(first.id) ?? "";
        const sealed = await sealedArtifactService.artifactFor(first.id, hash);
        expect(sealed && sha256(sealed)).toBe(hash);
        expect(Buffer.from(sealed ?? []).toString("latin1")).toMatch(/^age-encryption\.org\/v1\n-> X25519 /);
        expect(Buffer.from(sealed ?? []).includes(bundle.variables[0]?.value ?? "")).toBe(false);
        expect(await sealedArtifactService.artifactFor(second.id, hash)).toBeUndefined();
        expect(await sealedArtifactService.artifactFor(first.id, "0".repeat(64))).toBeUndefined();
    });

    it("refuses a bundle a container cannot take", async () => {
        const { first, deployment } = await seed();
        const bad = { ...bundle, variables: [{ name: "A=B", value: "x" }] };
        await expect(sealedArtifactService.sealForServer(deployment.id, first.id, bad)).rejects.toThrow();
    });
});
