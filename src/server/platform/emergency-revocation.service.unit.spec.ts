const mocks = vi.hoisted(() => {
    const deleted = (count: number) => vi.fn().mockResolvedValue({ count });
    return {
        transaction: {
            session: { deleteMany: deleted(4) },
            restApiKey: { deleteMany: deleted(3) },
            cliDeviceAuthorization: { deleteMany: deleted(1) },
            app: { updateMany: deleted(2) },
            tokenSigningKey: { deleteMany: deleted(2) },
            verification: { deleteMany: deleted(5) },
            twoFactor: { deleteMany: deleted(6) },
            user: { updateMany: deleted(6) },
            cloudflareConnection: {
                findMany: vi
                    .fn()
                    .mockResolvedValue([{ accountIds: ["acc-1", "acc-2"], organization: { name: "Acme" } }]),
            },
            objectStorageConnection: {
                findMany: vi.fn().mockResolvedValue([
                    {
                        name: "Backups",
                        bucketName: "acme",
                        endpoint: "https://s3.test",
                        organization: { name: "Acme" },
                    },
                ]),
            },
            containerRegistryConnection: {
                findMany: vi
                    .fn()
                    .mockResolvedValue([{ name: "GHCR", registryHost: "ghcr.io", organization: { name: "Beta" } }]),
            },
            gitConnection: { findMany: vi.fn().mockResolvedValue([]) },
        },
        transactionOptions: vi.fn(),
        record: vi.fn(),
    };
});
vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            $transaction: async (operation: (transaction: unknown) => Promise<unknown>, options: unknown) => {
                mocks.transactionOptions(options);
                return operation(mocks.transaction);
            },
        },
    },
}));
vi.mock("./platform-audit.service", () => ({ default: { record: mocks.record } }));

import emergencyRevocationService from "./emergency-revocation.service";

const { transaction } = mocks;

describe("EmergencyRevocationService", () => {
    beforeEach(() => vi.clearAllMocks());

    it("revokes every credential in one transaction and lists the connections customers must rotate", async () => {
        const report = await emergencyRevocationService.revokeAll({ resetTwoFactor: false });

        expect(report.counts).toEqual({
            sessions: 4,
            apiKeys: 3,
            cliLogins: 1,
            deployHooks: 2,
            signingKeys: 2,
            verifications: 5,
        });
        expect(transaction.app.updateMany).toHaveBeenCalledWith({
            where: { deployHookIdHash: { not: null } },
            data: { deployHookIdHash: null },
        });
        expect(transaction.twoFactor.deleteMany).not.toHaveBeenCalled();
        expect(transaction.user.updateMany).not.toHaveBeenCalled();
        // Fastploy's own bucket holds no keys, and no secret column is read.
        expect(transaction.objectStorageConnection.findMany).toHaveBeenCalledWith({
            where: { managed: false, deletedAt: null },
            select: { name: true, bucketName: true, endpoint: true, organization: { select: { name: true } } },
        });
        expect(report.connections).toEqual([
            { kind: "Cloudflare", name: "accounts acc-1, acc-2", organization: "Acme" },
            { kind: "Storage Connection", name: "Backups (bucket acme at https://s3.test)", organization: "Acme" },
            { kind: "Container Registry", name: "GHCR (ghcr.io)", organization: "Beta" },
        ]);
        expect(mocks.transactionOptions).toHaveBeenCalledWith({ timeout: 120_000 });
        expect(mocks.record).toHaveBeenCalledWith(
            expect.objectContaining({
                action: "platform.credentials.revoke_all",
                metadata: { counts: report.counts, connections: 3 },
            }),
            transaction,
        );
    });

    it("resets two-factor enrollments only when asked, after a new BETTER_AUTH_SECRET", async () => {
        const report = await emergencyRevocationService.revokeAll({ resetTwoFactor: true });

        expect(report.counts.twoFactorEnrollments).toBe(6);
        expect(transaction.user.updateMany).toHaveBeenCalledWith({
            where: { twoFactorEnabled: true },
            data: { twoFactorEnabled: false },
        });
    });

    it("prints counts and connections, and says when there is nothing to rotate", () => {
        const connection = { kind: "Git Connection", name: "GitLab (gitlab.com)", organization: "Acme" };
        expect(emergencyRevocationService.format({ counts: { sessions: 2 }, connections: [connection] })).toBe(
            [
                "Revoked:",
                "  sessions: 2",
                "Connections whose credentials their Organization must rotate with the provider:",
                "  Acme: Git Connection GitLab (gitlab.com)",
            ].join("\n"),
        );
        expect(emergencyRevocationService.format({ counts: {}, connections: [] })).toBe(
            "Revoked:\nConnections whose credentials their Organization must rotate with the provider:\n  none",
        );
    });
});
