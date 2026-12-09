import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import encryptionKeyRotationService from "@/server/platform/encryption-key-rotation.service";
import { CryptoUtils } from "@/server/utils/crypto.utils";

describe("encryption key rotation with PostgreSQL", () => {
    const ctx = createPrismaTestContext("key-rotation");
    afterEach(() => vi.unstubAllEnvs());

    async function app(data: { gitToken?: string; healthCheckHttpHeadersJson?: string }) {
        const { organization, compute } = await createTestOrganizationAndCompute("rotation");
        const { project, environment } = await createTestProjectAndEnvironment("rotation", organization.id, compute.id);
        return ctx.getDataAccess().client.app.create({
            data: { name: "web", projectId: project.id, environmentId: environment.id, sourceType: "GIT", ...data },
        });
    }

    it("rewrites every value of the previous key, finds ciphertext inside JSON, and resumes with nothing left", async () => {
        const db = ctx.getDataAccess().client;
        vi.stubEnv("FP_ENCRYPTION_KEY", "old-key");
        const { id } = await app({ gitToken: CryptoUtils.encrypt("git-token") });
        await db.environmentVariables.create({
            data: {
                environmentId: (await db.app.findUniqueOrThrow({ where: { id } })).environmentId,
                encryptedVariables: CryptoUtils.encrypt(JSON.stringify({ SHARED: "value" })),
            },
        });
        await db.platformAuditEvent.create({
            data: { action: "test", targetType: "TEST", metadata: { leaked: CryptoUtils.encrypt("nested") } },
        });
        vi.stubEnv("FP_ENCRYPTION_KEY", "new-key");
        vi.stubEnv("FP_ENCRYPTION_KEY_PREVIOUS", "old-key");

        await expect(encryptionKeyRotationService.reencryptAll({ check: true })).resolves.toEqual([
            { table: "App", column: "encryptedGitToken", previous: 1, unreadable: 0, embedded: 0 },
            { table: "EnvironmentVariables", column: "encryptedVariables", previous: 1, unreadable: 0, embedded: 0 },
            { table: "platform_audit_event", column: "metadata", previous: 0, unreadable: 0, embedded: 1 },
        ]);
        await encryptionKeyRotationService.reencryptAll();
        await expect(encryptionKeyRotationService.reencryptAll({ check: true })).resolves.toEqual([
            { table: "platform_audit_event", column: "metadata", previous: 0, unreadable: 0, embedded: 1 },
        ]);

        vi.stubEnv("FP_ENCRYPTION_KEY_PREVIOUS", "");
        const { gitToken } = await db.app.findUniqueOrThrow({ where: { id } });
        expect(CryptoUtils.decrypt(gitToken ?? "")).toBe("git-token");
        const [shared] = await db.environmentVariables.findMany();
        expect(JSON.parse(CryptoUtils.decrypt(shared.encryptedVariables))).toEqual({ SHARED: "value" });
    });

    it("encrypts health check headers and recordings stored in plaintext before migration 20261022110000", async () => {
        const db = ctx.getDataAccess().client;
        const headers = JSON.stringify([{ name: "Authorization", value: "Bearer probe-token" }]);
        const { id } = await app({ healthCheckHttpHeadersJson: headers });

        await expect(encryptionKeyRotationService.encryptFormerPlaintext()).resolves.toBe(1);
        await expect(encryptionKeyRotationService.encryptFormerPlaintext()).resolves.toBe(0);

        const stored = await db.app.findUniqueOrThrow({ where: { id } });
        expect(stored.healthCheckHttpHeadersJson).toMatch(/^v1:/);
        expect(CryptoUtils.decrypt(stored.healthCheckHttpHeadersJson ?? "")).toBe(headers);
    });
});
