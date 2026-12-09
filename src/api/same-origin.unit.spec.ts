import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import { checkRequestShape, MAX_BODY_BYTES } from "./same-origin";

const ORIGIN = "https://app.fastploy.test";

const contract = (method: "GET" | "POST" | "DELETE", maxBodyBytes?: number) =>
    defineContract({
        surface: "app",
        method,
        path: "/settings/name",
        summary: "Name",
        response: z.object({}),
        access: { kind: "signedIn" },
        ...(maxBodyBytes ? { maxBodyBytes } : {}),
    });

const request = (method: string, headers: Record<string, string>) =>
    new Request(`${ORIGIN}/api/app/settings/name`, { method, headers });

const json = { "content-type": "application/json" };

const status = (method: "GET" | "POST" | "DELETE", headers: Record<string, string>, maxBodyBytes?: number) =>
    checkRequestShape(request(method, headers), contract(method, maxBodyBytes), ORIGIN)?.status ?? "ok";

describe("the same-origin rules for cookie-authenticated requests", () => {
    it("takes a JSON POST or a DELETE from the public origin, from the same origin or with no fetch metadata", () => {
        expect(status("POST", { ...json, origin: ORIGIN, "sec-fetch-site": "same-origin" })).toBe("ok");
        expect(status("POST", { "content-type": "application/json; charset=utf-8", origin: ORIGIN })).toBe("ok");
        expect(status("DELETE", { origin: ORIGIN, "sec-fetch-site": "same-origin" })).toBe("ok");
    });

    it("refuses a POST that is not JSON with 415, as a cross-site form sends one", () => {
        expect(status("POST", { "content-type": "text/plain" })).toBe(415);
        expect(status("POST", { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN })).toBe(415);
        expect(status("POST", { origin: ORIGIN })).toBe(415);
    });

    it.each([
        ["no Origin", { ...json }],
        ["Origin: null", { ...json, origin: "null" }],
        ["another origin", { ...json, origin: "https://evil.test" }],
        ["Sec-Fetch-Site: same-site", { ...json, origin: ORIGIN, "sec-fetch-site": "same-site" }],
        ["Sec-Fetch-Site: cross-site", { ...json, origin: ORIGIN, "sec-fetch-site": "cross-site" }],
        ["Sec-Fetch-Site: none", { ...json, origin: ORIGIN, "sec-fetch-site": "none" }],
    ])("refuses a change with %s with 403", (_case, headers) => {
        expect(status("POST", headers)).toBe(403);
        expect(status("DELETE", headers)).toBe(403);
    });

    it("lets a GET come from the same origin, a typed URL or a bookmark, but not from another site", () => {
        expect(status("GET", {})).toBe("ok");
        expect(status("GET", { "sec-fetch-site": "same-origin" })).toBe("ok");
        expect(status("GET", { "sec-fetch-site": "none" })).toBe("ok");
        expect(status("GET", { "sec-fetch-site": "same-site" })).toBe(403);
        expect(status("GET", { "sec-fetch-site": "cross-site" })).toBe(403);
    });

    it("refuses a body longer than the contract allows with 413, 1 MiB unless it says more", () => {
        const sized = (length: number) => ({ ...json, origin: ORIGIN, "content-length": String(length) });
        expect(status("POST", sized(MAX_BODY_BYTES))).toBe("ok");
        expect(status("POST", sized(MAX_BODY_BYTES + 1))).toBe(413);
        expect(status("POST", sized(4 * MAX_BODY_BYTES), 8 * MAX_BODY_BYTES)).toBe("ok");
    });
});
