import { createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import type { RequestOptions } from "node:https";

type Sent = { url: URL; options: RequestOptions; body: string };
const https = vi.hoisted(() => ({
    request: vi.fn(),
    sent: [] as Sent[],
    answer: { statusCode: 200, statusMessage: "OK" },
    lookup: vi.fn(),
}));
vi.mock("node:https", async (importOriginal) => ({
    ...(await importOriginal<typeof import("node:https")>()),
    request: https.request,
}));
vi.mock("node:dns/promises", () => ({ lookup: https.lookup }));

import dataAccess from "@/server/adapters/db.client";
import { publicAddressLookup } from "@/server/utils/outbound-hostname.utils";
import service from "./notification.service";

vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            notificationWebhook: {
                findMany: vi.fn(),
                findFirst: vi.fn(),
                create: vi.fn(),
                updateMany: vi.fn(),
                deleteMany: vi.fn(),
            },
            app: { findUnique: vi.fn() },
            environment: { count: vi.fn() },
        },
    },
}));
vi.mock("@/server/utils/crypto.utils", () => ({
    CryptoUtils: { encrypt: (value: string) => `enc:${value}`, decrypt: (value: string) => value.slice(4) },
}));

const client = vi.mocked(dataAccess.client, true);
const sentBody = (index = 0) => JSON.parse(https.sent[index].body);
const sentHeaders = (index = 0) => https.sent[index].options.headers as Record<string, string>;
const webhookInput = (url: string, environmentIds: string[] = []) => ({
    name: "Shop",
    url,
    events: ["deployment.failed" as const],
    environmentIds,
});
const webhook = (url: string, events: string[] = ["deployment.succeeded", "deployment.failed", "alerts"]) => ({
    id: "hook-1",
    url: `enc:${url}`,
    signingSecret: "enc:whsec_test",
    events,
});

describe("Deployment notifications", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        https.sent = [];
        https.answer = { statusCode: 200, statusMessage: "OK" };
        https.request.mockImplementation((url: URL, options: RequestOptions, callback: (response: unknown) => void) => {
            const request = Object.assign(new EventEmitter(), {
                end(body: string) {
                    https.sent.push({ url, options, body });
                    callback({ ...https.answer, resume: () => undefined });
                },
            });
            return request;
        });
        client.app.findUnique.mockResolvedValue({
            name: "web",
            project: { name: "Shop", organizationId: "org-a" },
            environment: { name: "Production" },
            projectId: "project-1",
            environmentId: "env-prod",
            deployments: [
                { gitCommitHash: "abcdef1234", gitCommitMessage: "Fix cart\n\nlong body", trigger: "deploy" },
            ],
        } as never);
        client.notificationWebhook.findMany.mockResolvedValue([]);
    });

    it("adds a webhook with its URL encrypted and its own signing secret, and refuses plain HTTP", async () => {
        await service.saveWebhook("org-a", webhookInput("https://hooks.slack.com/x"));
        expect(client.notificationWebhook.create).toHaveBeenCalledWith({
            data: {
                organizationId: "org-a",
                name: "Shop",
                url: "enc:https://hooks.slack.com/x",
                events: ["deployment.failed"],
                environmentIds: [],
                signingSecret: expect.stringMatching(/^enc:whsec_[\w-]{43}$/),
            },
        });
        expect(client.environment.count).not.toHaveBeenCalled();
        await expect(service.saveWebhook("org-a", webhookInput("http://10.0.0.1/hook"))).rejects.toThrow(
            "Webhook URLs must use HTTPS.",
        );
        await expect(service.saveWebhook("org-a", webhookInput(""))).rejects.toThrow("Enter the Webhook URL.");
        expect(client.notificationWebhook.create).toHaveBeenCalledOnce();
    });

    it("edits a webhook of the Organization, keeping its URL when none is given and its signing secret", async () => {
        client.notificationWebhook.updateMany.mockResolvedValue({ count: 1 } as never);
        client.environment.count.mockResolvedValue(1);
        await service.saveWebhook("org-a", { ...webhookInput("", ["env-1", "env-1"]), id: "hook-1" });
        expect(client.environment.count).toHaveBeenCalledWith({
            where: { organizationId: "org-a", id: { in: ["env-1"] } },
        });
        expect(client.notificationWebhook.updateMany).toHaveBeenCalledWith({
            where: { id: "hook-1", organizationId: "org-a" },
            data: { name: "Shop", events: ["deployment.failed"], environmentIds: ["env-1"], url: undefined },
        });
        client.notificationWebhook.updateMany.mockResolvedValue({ count: 0 } as never);
        await expect(
            service.saveWebhook("org-a", { ...webhookInput("https://hooks.slack.com/y"), id: "hook-2" }),
        ).rejects.toThrow("Webhook not found.");
        expect(client.notificationWebhook.updateMany).toHaveBeenLastCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ url: "enc:https://hooks.slack.com/y" }) }),
        );
    });

    it("refuses Environments of another Organization", async () => {
        client.environment.count.mockResolvedValue(1);
        await expect(
            service.saveWebhook("org-a", webhookInput("https://hooks.slack.com/x", ["env-1", "env-other"])),
        ).rejects.toThrow("Choose Environments of this Organization.");
        expect(client.notificationWebhook.create).not.toHaveBeenCalled();
    });

    it("lists webhooks with a hint of the URL, never the URL or the signing secret", async () => {
        client.notificationWebhook.findMany.mockResolvedValue([
            {
                id: "hook-1",
                name: "Shop",
                url: "enc:https://hooks.slack.com/services/T1/B2/secretabcd",
                events: ["alerts"],
                environmentIds: [],
            },
        ] as never);
        await expect(service.listWebhooks("org-a")).resolves.toEqual([
            { id: "hook-1", name: "Shop", hint: "hooks.slack.com ···abcd", events: ["alerts"], environmentIds: [] },
        ]);
        expect(client.notificationWebhook.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { organizationId: "org-a" },
                select: expect.not.objectContaining({ signingSecret: true }),
            }),
        );
    });

    it("deletes and reveals only webhooks of the Organization", async () => {
        await service.deleteWebhook("org-a", "hook-1");
        expect(client.notificationWebhook.deleteMany).toHaveBeenCalledWith({
            where: { id: "hook-1", organizationId: "org-a" },
        });
        client.notificationWebhook.findFirst.mockResolvedValueOnce(webhook("https://hooks.slack.com/x") as never);
        await expect(service.getSigningSecret("org-a", "hook-1")).resolves.toBe("whsec_test");
        expect(client.notificationWebhook.findFirst).toHaveBeenCalledWith({
            where: { id: "hook-1", organizationId: "org-a" },
        });
        client.notificationWebhook.findFirst.mockResolvedValueOnce(null);
        await expect(service.getSigningSecret("org-b", "hook-1")).rejects.toThrow("Webhook not found.");
    });

    it.each([
        ["https://10.0.0.5/hook", "10.0.0.5"],
        ["https://169.254.169.254/latest/meta-data", "169.254.169.254"],
        ["https://100.100.100.100/hook", "100.100.100.100"],
        ["https://2130706433/hook", "127.0.0.1"],
        ["https://0x7f.1/hook", "127.0.0.1"],
        ["https://[::ffff:127.0.0.1]/hook", "[::ffff:7f00:1]"],
        ["https://[fd00::1]/hook", "[fd00::1]"],
        ["https://localhost/hook", "localhost"],
        ["https://api.localhost/hook", "api.localhost"],
        ["https://intranet/hook", "intranet"],
    ])("refuses to save %s", async (url, host) => {
        await expect(service.saveWebhook("org-a", webhookInput(url))).rejects.toThrow(
            `${host} is not a public internet address.`,
        );
        expect(client.notificationWebhook.create).not.toHaveBeenCalled();
        expect(https.lookup).not.toHaveBeenCalled();
    });

    it("sends over one new connection whose address the public lookup checks", async () => {
        client.notificationWebhook.findFirst.mockResolvedValue(webhook("https://hooks.slack.com/x") as never);
        await service.sendTest("org-a", "hook-1");
        const { url, options } = https.sent[0];
        expect(url.href).toBe("https://hooks.slack.com/x");
        expect(options).toMatchObject({ method: "POST", agent: false, lookup: publicAddressLookup });
        expect(options.signal).toBeInstanceOf(AbortSignal);
        expect(sentHeaders()).toMatchObject({
            "content-type": "application/json",
            "content-length": Buffer.byteLength(https.sent[0].body),
        });
    });

    it("refuses a saved address outside the public internet without connecting", async () => {
        client.notificationWebhook.findFirst.mockResolvedValue(webhook("https://192.168.1.20/x") as never);
        await expect(
            service.deliverAlert("org-a", "hook-1", "delivery-1", { event: "test", text: "hi" }),
        ).rejects.toThrow("192.168.1.20 is not a public internet address.");
        expect(https.request).not.toHaveBeenCalled();
    });

    it("fails the delivery with a clear message when the host resolves inside", async () => {
        const actual = await vi.importActual<typeof import("node:https")>("node:https");
        https.request.mockImplementationOnce(actual.request);
        https.lookup.mockResolvedValue([
            { address: "203.0.114.7", family: 4 },
            { address: "10.1.2.3", family: 4 },
        ]);
        client.notificationWebhook.findFirst.mockResolvedValue(webhook("https://hooks.example.com/x") as never);
        await expect(
            service.deliverAlert("org-a", "hook-1", "delivery-1", { event: "test", text: "hi" }),
        ).rejects.toThrow("hooks.example.com resolves to 10.1.2.3, which is not a public internet address.");
        expect(https.lookup).toHaveBeenCalledWith("hooks.example.com", expect.objectContaining({ all: true }));
    });

    it("signs every body with HMAC-SHA256 over the timestamp and the exact body", async () => {
        client.notificationWebhook.findFirst.mockResolvedValueOnce(null);
        await expect(service.sendTest("org-a", "hook-1")).rejects.toThrow("Webhook not found.");
        vi.useFakeTimers({ now: new Date("2026-09-25T12:00:00Z"), toFake: ["Date"] });
        client.notificationWebhook.findFirst.mockResolvedValue(webhook("https://hooks.slack.com/x") as never);
        try {
            await service.sendTest("org-a", "hook-1");
        } finally {
            vi.useRealTimers();
        }
        const headers = sentHeaders();
        const timestamp = 1_790_337_600;
        const expected = createHmac("sha256", "whsec_test").update(`${timestamp}.${https.sent[0].body}`).digest("hex");
        expect(headers["fastploy-signature"]).toBe(`t=${timestamp},v1=${expected}`);
        expect(headers["fastploy-event"]).toBe("test");
        expect(headers["fastploy-delivery"]).toMatch(/^[0-9a-f-]{36}$/);
    });

    it("delivers Alerts only to a webhook that takes them, keyed by the delivery id", async () => {
        const message = { event: "alert.opened", text: "Server offline: node-1" };
        client.notificationWebhook.findFirst.mockResolvedValueOnce(null);
        await expect(service.deliverAlert("org-a", "hook-1", "delivery-1", message)).resolves.toBe(false);
        expect(client.notificationWebhook.findFirst).toHaveBeenCalledWith({
            where: { id: "hook-1", organizationId: "org-a" },
        });
        client.notificationWebhook.findFirst.mockResolvedValue(
            webhook("https://hooks.slack.com/x", ["deployment.failed"]) as never,
        );
        await expect(service.deliverAlert("org-a", "hook-1", "delivery-1", message)).resolves.toBe(false);
        expect(https.request).not.toHaveBeenCalled();
        client.notificationWebhook.findFirst.mockResolvedValue(webhook("https://hooks.slack.com/x") as never);
        await expect(service.deliverAlert("org-a", "hook-1", "delivery-1", message)).resolves.toBe(true);
        expect(sentHeaders()["fastploy-delivery"]).toBe("delivery-1");
        expect(sentBody()).toEqual({ ...message, content: message.text });
        https.answer = { statusCode: 500, statusMessage: "Server Error" };
        await expect(service.deliverAlert("org-a", "hook-1", "delivery-1", message)).rejects.toThrow(
            "The Webhook answered 500 Server Error.",
        );
        // Redirects are not followed.
        https.answer = { statusCode: 302, statusMessage: "Found" };
        await expect(service.deliverAlert("org-a", "hook-1", "delivery-1", message)).rejects.toThrow(
            "The Webhook answered 302 Found.",
        );
    });

    it("sends a Deployment result to the webhooks that take its event and cover the App's Environment", async () => {
        await service.deploymentFinished({ appId: "app-1", deploymentId: "dep-1", succeeded: false, detail: "OOM" });
        expect(client.notificationWebhook.findMany).toHaveBeenCalledWith({
            where: {
                organizationId: "org-a",
                events: { has: "deployment.failed" },
                OR: [{ environmentIds: { isEmpty: true } }, { environmentIds: { has: "env-prod" } }],
            },
        });
        expect(https.request).not.toHaveBeenCalled();
    });

    it("posts a Slack and Discord readable message for a failure to every matching webhook", async () => {
        client.notificationWebhook.findMany.mockResolvedValue([
            webhook("https://hooks.slack.com/x"),
            { ...webhook("https://discord.com/api/webhooks/y"), id: "hook-2" },
        ] as never);
        await service.deploymentFinished({ appId: "app-1", deploymentId: "dep-1", succeeded: false, detail: "OOM" });
        expect(https.sent.map(({ url }) => url.href)).toEqual([
            "https://hooks.slack.com/x",
            "https://discord.com/api/webhooks/y",
        ]);
        const body = sentBody();
        expect(body.text).toContain("Deployment failed for web (Shop · Production) · abcdef1 Fix cart: OOM");
        expect(body.content).toBe(body.text);
        expect(body.event).toBe("deployment.failed");
        // Each delivery has its own id.
        expect(sentHeaders(0)["fastploy-delivery"]).not.toBe(sentHeaders(1)["fastploy-delivery"]);
    });

    it("tells a finished roll back apart from a deployment, and a failed one from neither", async () => {
        client.notificationWebhook.findMany.mockResolvedValue([webhook("https://hooks.slack.com/x")] as never);
        const app = {
            name: "web",
            project: { name: "Shop", organizationId: "org-a" },
            environment: { name: "Production" },
            projectId: "project-1",
            environmentId: "env-prod",
            deployments: [{ gitCommitHash: "abcdef1234", gitCommitMessage: "Fix cart", trigger: "rollback" }],
        };
        client.app.findUnique.mockResolvedValue(app as never);
        await service.deploymentFinished({ appId: "app-1", deploymentId: "dep-1", succeeded: true });
        expect(client.notificationWebhook.findMany).toHaveBeenLastCalledWith({
            where: expect.objectContaining({ events: { has: "deployment.rolled_back" } }),
        });
        expect(sentBody()).toMatchObject({
            event: "deployment.rolled_back",
            text: "Rolled back web (Shop · Production) · abcdef1 Fix cart",
        });
        // A cancel that put the previous version back is a roll back too.
        client.app.findUnique.mockResolvedValue({
            ...app,
            deployments: [{ ...app.deployments[0], trigger: "cancel" }],
        } as never);
        await service.deploymentFinished({ appId: "app-1", deploymentId: "dep-1", succeeded: true });
        expect(sentBody()).toMatchObject({ event: "deployment.rolled_back" });
        await service.deploymentFinished({ appId: "app-1", deploymentId: "dep-1", succeeded: false });
        expect(client.notificationWebhook.findMany).toHaveBeenLastCalledWith({
            where: expect.objectContaining({ events: { has: "deployment.failed" } }),
        });
    });

    it("logs a webhook that fails without stopping the others, and never throws", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        client.notificationWebhook.findMany.mockResolvedValue([
            webhook("https://10.0.0.1/x"),
            { ...webhook("https://hooks.slack.com/x"), id: "hook-2" },
        ] as never);
        await service.deploymentFinished({ appId: "app-1", deploymentId: "dep-1", succeeded: true });
        expect(https.sent.map(({ url }) => url.href)).toEqual(["https://hooks.slack.com/x"]);
        expect(warn).toHaveBeenCalledWith(
            "[Notifications] Webhook hook-1 did not take the result of Deployment dep-1.",
            expect.any(Error),
        );
        client.app.findUnique.mockRejectedValueOnce(new Error("database down"));
        await expect(
            service.deploymentFinished({ appId: "app-1", deploymentId: "dep-1", succeeded: false }),
        ).resolves.toBeUndefined();
        warn.mockRestore();
    });

    it("links a successful Deployment to its logs and reports the commit", async () => {
        vi.stubEnv("PUBLIC_URL", "https://fastploy.example/");
        client.notificationWebhook.findMany.mockResolvedValue([webhook("https://hooks.slack.com/x")] as never);
        client.app.findUnique.mockResolvedValueOnce({
            name: "web",
            project: { name: "Shop", organizationId: "org-a" },
            environment: { name: "Production" },
            projectId: "project-1",
            environmentId: "env-prod",
            deployments: [{ gitCommitHash: "abcdef1234", gitCommitMessage: null, trigger: "deploy" }],
        } as never);
        try {
            await service.deploymentFinished({ appId: "app-1", deploymentId: "dep-1", succeeded: true });
        } finally {
            vi.unstubAllEnvs();
        }
        const logsUrl = "https://fastploy.example/project-1/env-prod/app-1/deployments?logs=dep-1";
        expect(sentBody()).toMatchObject({
            event: "deployment.succeeded",
            text: `Deployed web (Shop · Production) · abcdef1\n${logsUrl}`,
            commit: "abcdef1234",
            logsUrl,
        });
    });

    it("omits commit, detail and logs when they are unknown", async () => {
        vi.stubEnv("PUBLIC_URL", "");
        client.notificationWebhook.findMany.mockResolvedValue([webhook("https://hooks.slack.com/x")] as never);
        client.app.findUnique.mockResolvedValueOnce({
            name: "web",
            project: { name: "Shop", organizationId: "org-a" },
            environment: { name: "Production" },
            projectId: "project-1",
            environmentId: "env-prod",
            deployments: [],
        } as never);
        try {
            await service.deploymentFinished({ appId: "app-1", deploymentId: "dep-1", succeeded: false });
        } finally {
            vi.unstubAllEnvs();
        }
        expect(sentBody()).toMatchObject({
            text: "Deployment failed for web (Shop · Production)",
            commit: null,
            logsUrl: null,
        });
    });

    it("does nothing without the App", async () => {
        client.app.findUnique.mockResolvedValueOnce(null);
        await service.deploymentFinished({ appId: "app-1", deploymentId: "dep-1", succeeded: true });
        expect(client.notificationWebhook.findMany).not.toHaveBeenCalled();
        expect(https.request).not.toHaveBeenCalled();
    });
});
