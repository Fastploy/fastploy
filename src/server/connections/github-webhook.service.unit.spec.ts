import { createHmac } from "node:crypto";

vi.mock("../adapters/github-app.adapter", () => ({
    default: {
        isConfigured: () => true,
        getWebhookSecret: () => "It's a Secret to Everybody",
    },
}));

import githubWebhookService from "./github-webhook.service";

describe("GitHubWebhookService", () => {
    it("accepts a valid SHA-256 signature", () => {
        const payload = Buffer.from("Hello, World!");
        expect(
            githubWebhookService.verifySignature(
                payload,
                "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17",
            ),
        ).toBe(true);
    });

    it("rejects a changed payload", () => {
        const payload = Buffer.from("changed");
        const signature = `sha256=${createHmac("sha256", "It's a Secret to Everybody").update("original").digest("hex")}`;
        expect(githubWebhookService.verifySignature(payload, signature)).toBe(false);
    });
});
