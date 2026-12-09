import type { Prisma } from "@prisma/client";
import { CryptoUtils } from "@/server/utils/crypto.utils";

export async function createNotificationWebhook(db: Prisma.TransactionClient, organizationId: string, createdAt: Date) {
    const webhookName = "Ops channel";
    await db.notificationWebhook.create({
        data: {
            organizationId,
            name: webhookName,
            url: CryptoUtils.encrypt("https://hooks.example.com/acme"),
            signingSecret: CryptoUtils.encrypt("e2e-signing-secret"),
            events: ["deployment.failed"],
            createdAt,
        },
    });
    return { webhookName };
}
