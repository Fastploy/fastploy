import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import { keys } from "@/shared/api/keys";
import { alertEmailSettingsZodModel } from "@/shared/model/alert.model";
import { notificationEvents, notificationWebhookInputZodModel } from "@/shared/model/notification-webhook.model";
import { usageAlertSettingsZodModel } from "@/shared/model/usage-alert.model";

const getNotifications = defineContract({
    surface: "app",
    method: "GET",
    path: "/notifications",
    summary:
        "Settings → Notifications: the signed-in admin's Alert emails, the usage Alert rules, the Webhooks without their URLs, and the Environments a Webhook can be limited to",
    response: z.object({
        emailAvailable: z.boolean(),
        alertEmails: alertEmailSettingsZodModel,
        usageAlerts: usageAlertSettingsZodModel.shape.rules,
        webhooks: z.array(
            z.object({
                id: z.string(),
                name: z.string(),
                /** Says where it posts without giving the secret path away. */
                hint: z.string(),
                events: z.array(z.enum(notificationEvents)),
                environmentIds: z.array(z.string()),
            }),
        ),
        environments: z.array(z.object({ id: z.string(), name: z.string() })),
    }),
    access: { kind: "organization", role: "admin" },
});

const stale = () => [keys.prefix(getNotifications)];
const webhook = z.object({ webhookId: z.string().uuid() });
const webhookAccess = {
    kind: "resource",
    resource: "notificationWebhook",
    param: "webhookId",
    level: "write",
} as const;

export const notificationContracts = {
    getNotifications,
    saveNotificationWebhook: defineContract({
        surface: "app",
        method: "POST",
        path: "/notification-webhooks",
        summary: "Create a notification Webhook, or change one; an empty URL keeps the saved one",
        body: notificationWebhookInputZodModel,
        response: z.undefined(),
        access: { kind: "organization", role: "admin" },
        invalidates: stale,
    }),
    deleteNotificationWebhook: defineContract({
        surface: "app",
        method: "DELETE",
        path: "/notification-webhooks/:webhookId",
        summary: "Delete a notification Webhook",
        params: webhook,
        response: z.undefined(),
        access: { ...webhookAccess, level: "delete" },
        destructive: true,
        activity: {
            action: "notificationWebhook.delete",
            target: (input) => ({ type: "notificationWebhook", id: input.params?.webhookId ?? "" }),
            summary: () => "Deleted a notification Webhook",
        },
        invalidates: stale,
    }),
    sendTestNotification: defineContract({
        surface: "app",
        method: "POST",
        path: "/notification-webhooks/:webhookId/test",
        summary: "Post a test message to a notification Webhook",
        params: webhook,
        response: z.undefined(),
        access: webhookAccess,
    }),
    revealWebhookSigningSecret: defineContract({
        surface: "app",
        method: "POST",
        path: "/notification-webhooks/:webhookId/signing-secret",
        summary: "Show a Webhook's signing secret, on request only: whoever holds it can sign messages as Fastploy",
        params: webhook,
        response: z.object({ secret: z.string() }),
        access: webhookAccess,
    }),
    saveAlertEmailSettings: defineContract({
        surface: "app",
        method: "POST",
        path: "/alert-email-settings",
        summary: "Turn Alert emails on or off for the Organization, and for the signed-in admin",
        body: alertEmailSettingsZodModel,
        response: z.undefined(),
        access: { kind: "organization", role: "admin" },
        invalidates: stale,
    }),
    saveUsageAlertRules: defineContract({
        surface: "app",
        method: "POST",
        path: "/usage-alert-rules",
        summary: "Save the Organization's usage Alert rules",
        body: usageAlertSettingsZodModel,
        response: z.undefined(),
        access: { kind: "organization", role: "admin" },
        invalidates: stale,
    }),
};
