import type { Prisma } from "@prisma/client";
import { CryptoUtils } from "@/server/utils/crypto.utils";

/**
 * The Organization's Domain, and a second Domain in a zone of a Cloudflare connection whose grant Cloudflare now
 * refuses. Their checks are dated now, so no background check starts during the run.
 */
export async function createDomains(
    db: Prisma.TransactionClient,
    {
        organizationId,
        computeId,
        ownerId,
        createdAt,
    }: {
        organizationId: string;
        computeId: string;
        ownerId: string;
        createdAt: Date;
    },
) {
    const domainName = "acme-shop.example";
    await db.domain.create({
        data: {
            organizationId,
            name: domainName,
            computeId,
            status: "VERIFIED",
            verifiedAt: new Date(),
            lastCheckedAt: new Date(),
            createdAt,
        },
    });
    const cloudflare = await db.cloudflareConnection.create({
        data: {
            organizationId,
            accountIds: ["0123456789abcdef0123456789abcdef"],
            accountNames: ["Acme Cloudflare"],
            encryptedAccessToken: CryptoUtils.encrypt("e2e-cloudflare-access-token"),
            accessTokenExpiresAt: new Date(Date.now() + 3_600_000),
            encryptedRefreshToken: CryptoUtils.encrypt("e2e-cloudflare-refresh-token"),
            scopes: ["zone:read", "dns:edit"],
            connectedByUserId: ownerId,
            lastError: "Cloudflare refused the grant: it was revoked.",
            createdAt,
        },
    });
    const refusedDomainName = "acme-cdn.example";
    await db.domain.create({
        data: {
            organizationId,
            name: refusedDomainName,
            computeId,
            cloudflareZoneId: "fedcba9876543210fedcba9876543210",
            cloudflareZoneName: refusedDomainName,
            cloudflareConnectionId: cloudflare.id,
            status: "VERIFIED",
            verifiedAt: new Date(),
            lastCheckedAt: new Date(),
            createdAt,
        },
    });
    return { domainName, refusedDomainName };
}
