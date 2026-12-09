import { DEFAULT_TRAFFIC_SETTINGS } from "@/shared/model/traffic-protection.model";
import { accessChanges } from "./app-access.utils";

const open = { ...DEFAULT_TRAFFIC_SETTINGS, protection: "NONE" };

describe("accessChanges", () => {
    it("names nothing when nothing changed, however the settings are written", () => {
        expect(accessChanges("web", open, { ...open })).toEqual([]);
        expect(accessChanges("web", open, { ...open, rateLimit: "CUSTOM" })).toEqual([]);
    });

    it("says what changed about who reaches the App, one entry per setting", () => {
        expect(
            accessChanges("web", open, {
                ...open,
                protection: "TEAM",
                rateLimit: "STRICT",
                allowedAddresses: ["203.0.113.7", "10.0.0.0/8"],
                securityHeaders: true,
            }),
        ).toEqual([
            {
                action: "app.protection.change",
                summary: "Set web's protection to team login",
                details: { from: "NONE", to: "TEAM" },
            },
            {
                action: "app.traffic.rate-limit",
                summary: "Set web's rate limit to strict: 5 a second per visitor, bursts of 50, 20 open at once",
                details: { from: "off", to: "strict: 5 a second per visitor, bursts of 50, 20 open at once" },
            },
            {
                action: "app.traffic.allowed-addresses",
                summary: "Let only 203.0.113.7, 10.0.0.0/8 reach web",
                details: { from: [], to: ["203.0.113.7", "10.0.0.0/8"] },
            },
            {
                action: "app.traffic.security-headers",
                summary: "Turned on security headers for web",
                details: { to: true },
            },
        ]);
    });

    it("names a custom rate, and opening the App to anyone again", () => {
        const custom = { ...open, rateLimit: "CUSTOM", rateLimitAverage: 60, rateLimitPeriod: "MINUTE" };
        expect(accessChanges("api", open, custom)[0].summary).toBe(
            "Set api's rate limit to custom: 60 a minute per visitor, bursts of 60",
        );
        expect(
            accessChanges("api", { ...open, allowedAddresses: ["203.0.113.7"], securityHeaders: true }, open).map(
                ({ summary }) => summary,
            ),
        ).toEqual(["Let anyone reach api", "Turned off security headers for api"]);
        expect(accessChanges("api", open, { ...open, protection: "ODD" })[0].summary).toBe(
            "Set api's protection to ODD",
        );
    });
});
