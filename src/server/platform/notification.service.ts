import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import type { NotificationWebhook } from "@prisma/client";
import dataAccess from "@/server/adapters/db.client";
import { CryptoUtils } from "@/server/utils/crypto.utils";
import { assertPublicHostname, publicAddressLookup } from "@/server/utils/outbound-hostname.utils";
import { configuredPublicOrigin } from "@/server/utils/public-origin.utils";
import { runsEarlierDeployment } from "@/shared/model/deployment-info.model";
import { FormValidationException } from "@/shared/model/form-validation-exception.model";
import type {
    NotificationEvent,
    NotificationWebhookInputModel,
    NotificationWebhookViewModel,
} from "@/shared/model/notification-webhook.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { appPath } from "@/shared/utils/dashboard-paths.utils";

type DeploymentOutcome = { appId: string; deploymentId: string; succeeded: boolean; detail?: string };
type DeploymentEvent = Exclude<NotificationEvent, "alerts">;
type DeployedApp = {
    name: string;
    projectId: string;
    environmentId: string;
    project: { name: string };
    environment: { name: string };
    deployments: { gitCommitHash: string | null; gitCommitMessage: string | null; trigger: string }[];
};

function commitLabel(deployment: DeployedApp["deployments"][number] | undefined) {
    if (!deployment?.gitCommitHash) return "";
    return ` · ${deployment.gitCommitHash.slice(0, 7)} ${deployment.gitCommitMessage?.split("\n")[0] ?? ""}`.trimEnd();
}

/** A finished roll back, a cancel's included, is its own event; one that failed is a failed Deployment like any other. */
function deploymentEvent(outcome: DeploymentOutcome, deployment: DeployedApp["deployments"][number] | undefined) {
    if (!outcome.succeeded) return "deployment.failed";
    return runsEarlierDeployment(deployment?.trigger) ? "deployment.rolled_back" : "deployment.succeeded";
}

const summaries: Record<DeploymentEvent, (target: string, detail?: string) => string> = {
    "deployment.succeeded": (target) => `Deployed ${target}`,
    "deployment.rolled_back": (target) => `Rolled back ${target}`,
    "deployment.failed": (target, detail) => `Deployment failed for ${target}${detail ? `: ${detail}` : ""}`,
};

function deploymentLogsUrl(app: DeployedApp, outcome: DeploymentOutcome) {
    const origin = configuredPublicOrigin();
    if (!origin) return undefined;
    const path = appPath({ ...app, appId: outcome.appId, tab: "deployments", logs: outcome.deploymentId });
    return `${origin}${path}`;
}

function deploymentMessage(app: DeployedApp, outcome: DeploymentOutcome, event: DeploymentEvent) {
    const deployment = app.deployments[0];
    const target = `${app.name} (${app.project.name} · ${app.environment.name})${commitLabel(deployment)}`;
    const summary = summaries[event](target, outcome.detail);
    const logsUrl = deploymentLogsUrl(app, outcome);
    return {
        event,
        text: logsUrl ? `${summary}\n${logsUrl}` : summary,
        app: { id: outcome.appId, name: app.name },
        project: app.project.name,
        environment: app.environment.name,
        deploymentId: outcome.deploymentId,
        commit: deployment?.gitCommitHash ?? null,
        logsUrl: logsUrl ?? null,
    };
}

type WebhookMessage = { event: string; text: string } & Record<string, unknown>;
type SigningWebhook = { url: string; signingSecret: string };

/**
 * `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`, keyed with the webhook's signing secret.
 * The timestamp lets a receiver refuse replayed deliveries.
 */
function signature(secret: string, body: string, timestamp: number) {
    return `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

/** Checked on save and on every send. */
function assertWebhookUrl(url: string) {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") throw new ServiceException("Webhook URLs must use HTTPS.");
    assertPublicHostname(parsed.hostname);
    return parsed;
}

/**
 * Neither the saved host nor a later DNS answer reaches the control plane's own or private networks. Redirects are not
 * followed.
 */
function postJson(url: URL, headers: Record<string, string>, body: string) {
    return new Promise<IncomingMessage>((resolve, reject) => {
        request(
            url,
            {
                method: "POST",
                headers: { ...headers, "content-type": "application/json", "content-length": Buffer.byteLength(body) },
                agent: false,
                lookup: publicAddressLookup,
                signal: AbortSignal.timeout(5000),
            },
            (response) => {
                response.resume();
                resolve(response);
            },
        )
            .on("error", reject)
            .end(body);
    });
}

function decrypted(webhook: NotificationWebhook) {
    return {
        ...webhook,
        url: CryptoUtils.decrypt(webhook.url),
        signingSecret: CryptoUtils.decrypt(webhook.signingSecret),
    };
}

/** Enough to recognise a webhook; the URL itself is a secret. */
function urlHint(url: string) {
    return `${new URL(url).host} ···${url.slice(-4)}`;
}

/**
 * The body carries `text` for Slack, `content` for Discord, and structured fields for everything else; every body is
 * signed with its webhook's key.
 */
class NotificationService {
    async listWebhooks(organizationId: string): Promise<NotificationWebhookViewModel[]> {
        const webhooks = await dataAccess.client.notificationWebhook.findMany({
            where: { organizationId },
            orderBy: { createdAt: "asc" },
            select: { id: true, name: true, url: true, events: true, environmentIds: true },
        });
        return webhooks.map(({ url, events, ...webhook }) => ({
            ...webhook,
            events: events as NotificationEvent[],
            hint: urlHint(CryptoUtils.decrypt(url)),
        }));
    }

    /** Editing with an empty URL keeps the saved URL, which never goes back to the browser. */
    async saveWebhook(organizationId: string, { id, ...input }: NotificationWebhookInputModel) {
        if (input.url) assertWebhookUrl(input.url);
        const environmentIds = [...new Set(input.environmentIds)];
        await this.assertEnvironments(organizationId, environmentIds);
        const url = input.url ? CryptoUtils.encrypt(input.url) : undefined;
        const data = { name: input.name, events: input.events, environmentIds, url };
        if (id) {
            const { count } = await dataAccess.client.notificationWebhook.updateMany({
                where: { id, organizationId },
                data,
            });
            if (count === 0) throw new ServiceException("Webhook not found.");
            return;
        }
        if (!url) throw new FormValidationException("Enter the Webhook URL.", { url: ["Enter the Webhook URL."] });
        await dataAccess.client.notificationWebhook.create({
            data: {
                ...data,
                url,
                organizationId,
                signingSecret: CryptoUtils.encrypt(`whsec_${randomBytes(32).toString("base64url")}`),
            },
        });
    }

    async deleteWebhook(organizationId: string, id: string) {
        await dataAccess.client.notificationWebhook.deleteMany({ where: { id, organizationId } });
    }

    async getSigningSecret(organizationId: string, id: string) {
        return (await this.requireWebhook(organizationId, id)).signingSecret;
    }

    async sendTest(organizationId: string, id: string) {
        await this.post(await this.requireWebhook(organizationId, id), {
            event: "test",
            text: "Fastploy notifications are connected. The events this Webhook takes will appear here.",
        });
    }

    /**
     * The delivery id is its idempotency key. False when the webhook is gone or no longer takes Alerts; throws when the
     * post fails.
     */
    async deliverAlert(
        organizationId: string,
        webhookId: string,
        deliveryId: string,
        message: WebhookMessage,
    ): Promise<boolean> {
        const webhook = await dataAccess.client.notificationWebhook.findFirst({
            where: { id: webhookId, organizationId },
        });
        if (!webhook?.events.includes("alerts")) return false;
        await this.post(decrypted(webhook), message, deliveryId);
        return true;
    }

    /** Never throws: a missing or failing webhook must not affect the Deployment itself. */
    async deploymentFinished(outcome: DeploymentOutcome) {
        try {
            const app = await dataAccess.client.app.findUnique({
                where: { id: outcome.appId },
                select: {
                    name: true,
                    projectId: true,
                    environmentId: true,
                    project: { select: { name: true, organizationId: true } },
                    environment: { select: { name: true } },
                    deployments: {
                        where: { id: outcome.deploymentId },
                        select: { gitCommitHash: true, gitCommitMessage: true, trigger: true },
                    },
                },
            });
            if (!app) return;
            const event = deploymentEvent(outcome, app.deployments[0]);
            const webhooks = await dataAccess.client.notificationWebhook.findMany({
                where: {
                    organizationId: app.project.organizationId,
                    events: { has: event },
                    OR: [{ environmentIds: { isEmpty: true } }, { environmentIds: { has: app.environmentId } }],
                },
            });
            const message = deploymentMessage(app, outcome, event);
            await Promise.all(
                webhooks.map((webhook) =>
                    this.post(decrypted(webhook), message).catch((error: unknown) =>
                        console.warn(
                            `[Notifications] Webhook ${webhook.id} did not take the result of Deployment ${outcome.deploymentId}.`,
                            error,
                        ),
                    ),
                ),
            );
        } catch (error) {
            console.warn(`[Notifications] Could not deliver the result of Deployment ${outcome.deploymentId}.`, error);
        }
    }

    private async requireWebhook(organizationId: string, id: string) {
        const webhook = await dataAccess.client.notificationWebhook.findFirst({ where: { id, organizationId } });
        if (!webhook) throw new ServiceException("Webhook not found.");
        return decrypted(webhook);
    }

    /** A webhook for an Environment it cannot see would never send. */
    private async assertEnvironments(organizationId: string, environmentIds: string[]) {
        if (environmentIds.length === 0) return;
        const found = await dataAccess.client.environment.count({
            where: { organizationId, id: { in: environmentIds } },
        });
        if (found !== environmentIds.length) throw new ServiceException("Choose Environments of this Organization.");
    }

    private async post(webhook: SigningWebhook, message: WebhookMessage, deliveryId: string = randomUUID()) {
        const url = assertWebhookUrl(webhook.url);
        const body = JSON.stringify({ ...message, content: message.text });
        const response = await postJson(
            url,
            {
                "fastploy-event": message.event,
                "fastploy-delivery": deliveryId,
                "fastploy-signature": signature(webhook.signingSecret, body, Math.floor(Date.now() / 1000)),
            },
            body,
        );
        const status = response.statusCode ?? 0;
        if (status < 200 || status > 299) {
            throw new ServiceException(`The Webhook answered ${status} ${response.statusMessage}.`);
        }
    }
}

const notificationService = new NotificationService();
export default notificationService;
