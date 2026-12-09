import { bind } from "@/api/bind";
import alertService from "@/server/alerts/alert.service";
import usageAlertService from "@/server/alerts/usage-alert.service";
import { isEmailDeliveryEnabled } from "@/server/config/platform-config";
import notificationService from "@/server/platform/notification.service";
import projectService from "@/server/projects/project.service";
import { notificationContracts } from "@/shared/contracts/app/notifications";

export const notificationRoutes = [
    bind(notificationContracts.getNotifications, async ({ identity: { session } }) => {
        const [webhooks, alertEmails, usageAlerts, projects] = await Promise.all([
            notificationService.listWebhooks(session.organizationId),
            alertService.getEmailSettings(session.organizationId, session.userId),
            usageAlertService.getRules(session.organizationId),
            projectService.getAll(session.organizationId),
        ]);
        const environments = projects.flatMap((project) =>
            project.environments.map(({ id, name }) => ({ id, name: `${project.name} · ${name}` })),
        );
        return { emailAvailable: isEmailDeliveryEnabled(), alertEmails, usageAlerts, webhooks, environments };
    }),
    bind(notificationContracts.saveNotificationWebhook, async ({ identity: { session }, body }) => {
        await notificationService.saveWebhook(session.organizationId, body);
        return undefined;
    }),
    bind(notificationContracts.deleteNotificationWebhook, async ({ identity: { session }, params }) => {
        await notificationService.deleteWebhook(session.organizationId, params.webhookId);
        return undefined;
    }),
    bind(notificationContracts.sendTestNotification, async ({ identity: { session }, params }) => {
        await notificationService.sendTest(session.organizationId, params.webhookId);
        return undefined;
    }),
    bind(notificationContracts.revealWebhookSigningSecret, async ({ identity: { session }, params }) => ({
        secret: await notificationService.getSigningSecret(session.organizationId, params.webhookId),
    })),
    bind(notificationContracts.saveAlertEmailSettings, async ({ identity: { session }, body }) => {
        await alertService.saveEmailSettings(session.organizationId, session.userId, body);
        return undefined;
    }),
    bind(notificationContracts.saveUsageAlertRules, async ({ identity: { session }, body }) => {
        await usageAlertService.saveRules(session.organizationId, body.rules);
        return undefined;
    }),
];
