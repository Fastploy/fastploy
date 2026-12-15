import { describe, expect, it } from "vitest";
import { reconnectToAllow } from "./cloudflare.model";

describe("reconnectToAllow", () => {
    it("lists what each missing scope allows", () => {
        expect(reconnectToAllow("analytics.read", "cache.purge")).toBe(
            "Reconnect Cloudflare to allow showing traffic analytics and purging the cache on deploy.",
        );
    });

    it("says to switch on the token scope, which Cloudflare's consent page starts off", () => {
        expect(reconnectToAllow("account-api-tokens.write")).toBe(
            "Reconnect Cloudflare to allow creating R2 keys. On Cloudflare's page, turn on Account API Tokens Write, which starts off.",
        );
    });
});
