import type { Prisma } from "@prisma/client";
import dataAccess from "../adapters/db.client";
import platformAuditService from "./platform-audit.service";

/** Deleting every row of the larger tables may take longer than Prisma's default five seconds. */
const TRANSACTION_TIMEOUT_MS = 120_000;

/** Only the customer can rotate its credentials, with the provider. */
type ProviderConnection = { kind: string; name: string; organization: string };

type RevocationReport = {
    counts: Record<string, number>;
    connections: ProviderConnection[];
};

const organization = { select: { name: true } } as const;

/** No secret column is read. */
async function providerConnections(transaction: Prisma.TransactionClient): Promise<ProviderConnection[]> {
    const [cloudflare, storage, registries, git] = await Promise.all([
        transaction.cloudflareConnection.findMany({ select: { accountIds: true, organization } }),
        // A managed connection is Fastploy's own bucket and holds no keys; the platform's R2 key is rotated apart.
        transaction.objectStorageConnection.findMany({
            where: { managed: false, deletedAt: null },
            select: { name: true, bucketName: true, endpoint: true, organization },
        }),
        transaction.containerRegistryConnection.findMany({ select: { name: true, registryHost: true, organization } }),
        transaction.gitConnection.findMany({ select: { name: true, host: true, organization } }),
    ]);
    return [
        ...cloudflare.map((row) => ({
            kind: "Cloudflare",
            name: `accounts ${row.accountIds.join(", ")}`,
            organization: row.organization.name,
        })),
        ...storage.map((row) => ({
            kind: "Storage Connection",
            name: `${row.name} (bucket ${row.bucketName} at ${row.endpoint})`,
            organization: row.organization.name,
        })),
        ...registries.map((row) => ({
            kind: "Container Registry",
            name: `${row.name} (${row.registryHost})`,
            organization: row.organization.name,
        })),
        ...git.map((row) => ({
            kind: "Git Connection",
            name: `${row.name} (${row.host})`,
            organization: row.organization.name,
        })),
    ];
}

/**
 * For when the control plane's database, backups or production secrets may have leaked. Agent credentials stay:
 * revoking them would disconnect every customer Server, and nothing can enrol one again without the customer.
 */
class EmergencyRevocationService {
    async revokeAll({ resetTwoFactor }: { resetTwoFactor: boolean }): Promise<RevocationReport> {
        return dataAccess.client.$transaction(
            async (transaction) => {
                const counts: Record<string, number> = {
                    sessions: (await transaction.session.deleteMany()).count,
                    apiKeys: (await transaction.restApiKey.deleteMany()).count,
                    cliLogins: (await transaction.cliDeviceAuthorization.deleteMany()).count,
                    deployHooks: (
                        await transaction.app.updateMany({
                            where: { deployHookIdHash: { not: null } },
                            data: { deployHookIdHash: null },
                        })
                    ).count,
                    // Deleted rather than retired: a retired key stays published for 30 minutes, and whoever holds a
                    // leaked private key could mint Zeeli Vault tokens until then. The next token makes a new key.
                    signingKeys: (await transaction.tokenSigningKey.deleteMany()).count,
                    verifications: (await transaction.verification.deleteMany()).count,
                };
                if (resetTwoFactor) {
                    counts.twoFactorEnrollments = (await transaction.twoFactor.deleteMany()).count;
                    await transaction.user.updateMany({
                        where: { twoFactorEnabled: true },
                        data: { twoFactorEnabled: false },
                    });
                }
                const connections = await providerConnections(transaction);
                await platformAuditService.record(
                    {
                        action: "platform.credentials.revoke_all",
                        targetType: "PLATFORM",
                        reason: "Emergency revocation from the control-plane host",
                        metadata: { counts, connections: connections.length },
                    },
                    transaction,
                );
                return { counts, connections };
            },
            { timeout: TRANSACTION_TIMEOUT_MS },
        );
    }

    format({ counts, connections }: RevocationReport): string {
        const revoked = Object.entries(counts).map(([name, count]) => `  ${name}: ${count}`);
        const rotate =
            connections.length === 0
                ? ["  none"]
                : connections.map(({ kind, name, organization }) => `  ${organization}: ${kind} ${name}`);
        return [
            "Revoked:",
            ...revoked,
            "Connections whose credentials their Organization must rotate with the provider:",
            ...rotate,
        ].join("\n");
    }
}

const emergencyRevocationService = new EmergencyRevocationService();
export default emergencyRevocationService;
