import type { Prisma } from "@prisma/client";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import emailService from "../platform/email.service";
import notificationService from "../platform/notification.service";
import { configuredPublicOrigin } from "../utils/public-origin.utils";
import { type AlertEvent, WEBHOOK_RECIPIENT_PREFIX } from "./alert.service";
import { alertEmail, alertWebhookMessage } from "./alert-message.utils";

/** With the back-off below, the attempts span about three hours. */
const MAX_ATTEMPTS = 8;
const MAX_RETRY_DELAY_MS = 60 * 60_000;
/** Should a run stop mid-send, another may try the delivery after this long. */
const CLAIM_MS = 5 * 60_000;
const BATCH_SIZE = 100;
/** Each send waits on an SMTP server or a webhook receiver. */
const DELIVERY_CONCURRENCY = 4;

const deliveryInclude = {
    alert: {
        include: {
            organization: { select: { name: true } },
            app: {
                select: {
                    id: true,
                    name: true,
                    project: { select: { id: true, name: true } },
                    environment: { select: { id: true, name: true } },
                },
            },
            compute: { select: { id: true, name: true } },
        },
    },
} satisfies Prisma.AlertDeliveryInclude;

type Delivery = Prisma.AlertDeliveryGetPayload<{ include: typeof deliveryInclude }>;

function retryDelay(attempts: number) {
    return Math.min(MAX_RETRY_DELAY_MS, 60_000 * 2 ** (attempts - 1));
}

/**
 * A delivery is claimed before it is sent, so two runs never send it twice. A process that stops after sending but
 * before recording it sends again: webhook receivers can tell by the `Fastploy-Delivery` id.
 */
class AlertDeliveryService {
    private sending = false;

    async sendDue(): Promise<void> {
        if (this.sending) return;
        this.sending = true;
        try {
            const due = await dataAccess.client.alertDelivery.findMany({
                where: { sentAt: null, attempts: { lt: MAX_ATTEMPTS }, nextAttemptAt: { lte: new Date() } },
                orderBy: { createdAt: "asc" },
                take: BATCH_SIZE,
                include: deliveryInclude,
            });
            // One Alert's deliveries to one recipient go in order, so they hear it open before it resolves;
            // recipients go side by side.
            const queues = Map.groupBy(due, ({ alertId, recipient }) => `${alertId} ${recipient}`).values();
            await mapConcurrent(Array.from(queues), DELIVERY_CONCURRENCY, (queue) => this.deliverInOrder(queue));
        } finally {
            this.sending = false;
        }
    }

    private async deliverInOrder(deliveries: Delivery[]) {
        for (const delivery of deliveries) {
            await this.deliver(delivery);
        }
    }

    private async deliver(delivery: Delivery) {
        const claimed = await dataAccess.client.alertDelivery.updateMany({
            where: { id: delivery.id, sentAt: null, nextAttemptAt: delivery.nextAttemptAt },
            data: { nextAttemptAt: new Date(Date.now() + CLAIM_MS) },
        });
        if (claimed.count === 0) return;
        try {
            if (await this.send(delivery)) {
                await dataAccess.client.alertDelivery.update({
                    where: { id: delivery.id },
                    data: { sentAt: new Date(), attempts: delivery.attempts + 1, lastError: null },
                });
            } else {
                await dataAccess.client.alertDelivery.delete({ where: { id: delivery.id } });
            }
        } catch (error) {
            await this.recordFailure(delivery, error);
        }
    }

    /** False when nobody is left to send it to, or it no longer says anything new. */
    private async send(delivery: Delivery): Promise<boolean> {
        const { alert } = delivery;
        const event = delivery.event as AlertEvent;
        // An Alert that resolved before anyone heard of it opening is told once, by its resolution.
        if (event === "OPENED" && alert.resolvedAt) return false;
        const message = { ...alert, organizationName: alert.organization.name };
        const origin = configuredPublicOrigin();
        if (delivery.recipient.startsWith(WEBHOOK_RECIPIENT_PREFIX)) {
            return notificationService.deliverAlert(
                alert.organizationId,
                delivery.recipient.slice(WEBHOOK_RECIPIENT_PREFIX.length),
                delivery.id,
                alertWebhookMessage(message, event, origin),
            );
        }
        const user = await dataAccess.client.user.findUnique({
            where: { id: delivery.recipient },
            select: { email: true, banned: true, deletedAt: true },
        });
        if (!user || user.banned || user.deletedAt) return false;
        const { subject, html, text } = alertEmail(message, event, origin);
        await emailService.send(user.email, subject, html, text);
        return true;
    }

    private async recordFailure(delivery: Delivery, error: unknown) {
        const attempts = delivery.attempts + 1;
        const lastError = (error instanceof Error ? error.message : String(error)).slice(0, 500);
        await dataAccess.client.alertDelivery.update({
            where: { id: delivery.id },
            data: { attempts, lastError, nextAttemptAt: new Date(Date.now() + retryDelay(attempts)) },
        });
        if (attempts >= MAX_ATTEMPTS) {
            console.error(`[Alerts] Gave up on delivery ${delivery.id} after ${attempts} attempts: ${lastError}`);
        }
    }
}

const alertDeliveryService = new AlertDeliveryService();
export default alertDeliveryService;
