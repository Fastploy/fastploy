import * as z from "zod";

/** What a webhook can send: Deployment results by event, and Alerts as they open and resolve. */
export const notificationEvents = [
    "deployment.succeeded",
    "deployment.failed",
    "deployment.rolled_back",
    "alerts",
] as const;
export type NotificationEvent = (typeof notificationEvents)[number];

export const notificationEventLabels: Record<NotificationEvent, string> = {
    "deployment.succeeded": "Deployments succeeded",
    "deployment.failed": "Deployments failed",
    "deployment.rolled_back": "Rollbacks",
    alerts: "Alerts",
};

export const notificationWebhookInputZodModel = z.object({
    /** The webhook being edited; none adds one. */
    id: z.string().uuid().optional(),
    name: z.string().trim().min(1, "Enter a name.").max(100),
    /** Empty keeps the saved URL of a webhook being edited. */
    url: z
        .string()
        .trim()
        .max(2048)
        .refine((value) => !value || URL.canParse(value), "Enter a full URL, starting with https://.")
        .refine((value) => !value || value.startsWith("https://"), "Webhook URLs must use HTTPS."),
    events: z.array(z.enum(notificationEvents)).min(1, "Choose at least one event."),
    /** None for every Environment. */
    environmentIds: z.array(z.string().max(100)).max(500),
});

export type NotificationWebhookInputModel = z.infer<typeof notificationWebhookInputZodModel>;

/** A webhook as Settings shows it. The URL is a secret, so only its host and last characters leave the server. */
export type NotificationWebhookViewModel = {
    id: string;
    name: string;
    hint: string;
    events: NotificationEvent[];
    environmentIds: string[];
};
