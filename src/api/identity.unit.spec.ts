const mocks = vi.hoisted(() => ({ session: vi.fn(), operator: vi.fn(), apiKey: vi.fn() }));
vi.mock("@/server/auth/user-session.service", () => ({
    default: { readWithHeaders: mocks.session, readOperatorWithHeaders: mocks.operator },
}));
vi.mock("@/server/utils/requester-identity.utils", () => ({ getIdentityFromApiKeyHeader: mocks.apiKey }));

import * as z from "zod";
import { defineContract, rawResponse } from "@/shared/api/contract";
import { identify } from "./identity";

const session = { userId: "user-1", email: "owner@example.com", organizationId: "org-1", organizationRole: "owner" };
const keyIdentity = { type: "apiKey", session, scope: { role: "FULL", projectIds: [], environmentIds: [] } };

const contract = (surface: "app" | "v1", method: "GET" | "POST", auth?: ("apiKey" | "session")[]) =>
    defineContract({
        surface,
        method,
        path: "/whoami",
        summary: "Who",
        response: z.object({}),
        access: { kind: "signedIn" },
        ...(auth ? { auth } : {}),
    });

const NOBODY = { identity: null, setCookie: [] };

const request = (headers: Record<string, string> = {}) => new Request("http://localhost/api/x/whoami", { headers });

describe("identify", () => {
    beforeEach(() => {
        mocks.session.mockReset().mockResolvedValue({ session, setCookie: ["session=fresh"] });
        mocks.apiKey.mockReset().mockResolvedValue(keyIdentity);
    });

    it("reads the session of /api/app, from the cookie cache only for a GET, with its Set-Cookie", async () => {
        const read = request({ cookie: "session=1" });

        expect(await identify(read, contract("app", "GET"))).toEqual({
            identity: { type: "session", session },
            setCookie: ["session=fresh"],
        });
        expect(mocks.session).toHaveBeenLastCalledWith(read.headers, { cache: true });
        await identify(read, contract("app", "POST"));
        expect(mocks.session).toHaveBeenLastCalledWith(read.headers, { cache: false });
    });

    it("reads a stream's session from the database, so a revoked session cannot keep reading it", async () => {
        const read = request({ cookie: "session=1" });
        const stream = defineContract({
            surface: "raw",
            kind: "stream",
            method: "GET",
            path: "/api/events",
            summary: "Events",
            response: rawResponse,
            access: { kind: "signedIn" },
        });
        await identify(read, stream);
        expect(mocks.session).toHaveBeenLastCalledWith(read.headers, { cache: false });
    });

    it("keeps the cookie cache a read from the database wrote out of its answer, but passes a clear", async () => {
        const cached = "better-auth.session_data=eyJvbGQifQ; Max-Age=300; Path=/; HttpOnly";
        const secure = "__Secure-better-auth.session_data=eyJvbGQifQ; Max-Age=300; Path=/; HttpOnly; Secure";
        const token = "better-auth.session_token=abc.def; Max-Age=604800; Path=/; HttpOnly";
        const cleared = "better-auth.session_data=; Max-Age=0; Path=/; HttpOnly";
        mocks.session.mockResolvedValue({ session, setCookie: [cached, secure, token] });
        const read = request({ cookie: "session=1" });

        // A GET reads the cookie cache, and refreshes it when it ran out.
        expect((await identify(read, contract("app", "GET"))).setCookie).toEqual([cached, secure, token]);
        // A change, or a stream that answers once its first state is ready, read the session before a newer
        // answer, such as an Organization switch, may have rewritten the cache: theirs must not undo it.
        expect((await identify(read, contract("app", "POST"))).setCookie).toEqual([token]);

        mocks.session.mockResolvedValue({ session: null, setCookie: [cleared, token] });
        expect((await identify(read, contract("app", "POST"))).setCookie).toEqual([cleared, token]);
    });

    it("refuses an API key on /api/app, even beside a session cookie, without reading the session", async () => {
        expect(
            await identify(request({ authorization: "Bearer fp_key", cookie: "s=1" }), contract("app", "GET")),
        ).toEqual(NOBODY);
        expect(mocks.session).not.toHaveBeenCalled();
        expect(mocks.apiKey).not.toHaveBeenCalled();
    });

    it("takes an API key on /api/v1 and ignores cookies, but refuses a session there", async () => {
        const keyed = request({ authorization: "Bearer fp_key", "user-agent": "fastploy-cli/1.0.0" });
        expect(await identify(keyed, contract("v1", "GET"))).toEqual({ identity: keyIdentity, setCookie: [] });
        expect(mocks.apiKey).toHaveBeenCalledWith("Bearer fp_key", "fastploy-cli/1.0.0");
        await identify(keyed, contract("v1", "POST"));
        expect(mocks.apiKey).toHaveBeenLastCalledWith("Bearer fp_key", "fastploy-cli/1.0.0");

        expect(await identify(request({ cookie: "session=1" }), contract("v1", "GET"))).toEqual(NOBODY);
        expect(mocks.session).not.toHaveBeenCalled();
    });

    it("takes both on a v1 contract the dashboard calls with its session", async () => {
        const both = contract("v1", "GET", ["apiKey", "session"]);
        expect(await identify(request({ cookie: "session=1" }), both)).toMatchObject({ identity: { type: "session" } });
        expect(await identify(request({ authorization: "Bearer fp_key" }), both)).toMatchObject({
            identity: keyIdentity,
        });
    });

    it("answers null for an unknown key or no session", async () => {
        mocks.apiKey.mockResolvedValue(null);
        mocks.session.mockResolvedValue({ session: null, setCookie: ["session_token=; Max-Age=0"] });
        expect(await identify(request({ authorization: "Bearer nope" }), contract("v1", "GET"))).toEqual(NOBODY);
        expect(await identify(request(), contract("app", "GET"))).toEqual({
            identity: null,
            setCookie: ["session_token=; Max-Age=0"],
        });
    });

    it("reads an operator from the database, without a membership, and never takes an API key for it", async () => {
        const operator = {
            userId: "op-1",
            email: "op@example.com",
            organizationId: "",
            organizationRole: "",
            platformRole: "platform_operator",
        };
        mocks.operator.mockResolvedValue({ session: operator, setCookie: [] });
        const platform = defineContract({
            surface: "app",
            method: "GET",
            path: "/operator/overview",
            summary: "Overview",
            response: z.object({}),
            access: { kind: "platform", level: "reader" },
        });
        const read = request({ cookie: "session=1" });

        expect(await identify(read, platform)).toEqual({
            identity: { type: "session", session: operator },
            setCookie: [],
        });
        expect(mocks.operator).toHaveBeenCalledWith(read.headers);
        expect(mocks.session).not.toHaveBeenCalled();
        expect(await identify(request({ authorization: "Bearer fp_key" }), platform)).toEqual(NOBODY);
    });

    it("reads fresh for a contract that answers a secret, even on a GET", async () => {
        const secret = defineContract({
            surface: "app",
            method: "GET",
            path: "/apps/:appId/tunnel/connection",
            summary: "Connection",
            params: z.object({ appId: z.string() }),
            response: z.object({}),
            access: { kind: "resource", resource: "app", param: "appId", level: "deploy" },
            cache: false,
        });
        await identify(request({}), secret);
        expect(mocks.session).toHaveBeenLastCalledWith(expect.anything(), { cache: false });
    });

    it("lets someone with no ACTIVE membership ask who they are, and nothing else", async () => {
        const operator = { userId: "op-1", email: "op@example.com", organizationId: "", organizationRole: "" };
        mocks.session.mockResolvedValue({ session: null, setCookie: [] });
        mocks.operator.mockResolvedValue({ session: operator, setCookie: [] });
        const me = defineContract({
            surface: "app",
            method: "GET",
            path: "/me",
            summary: "Me",
            response: z.object({}),
            access: { kind: "signedIn", withoutOrganization: true },
        });

        expect(await identify(request({ cookie: "s=1" }), me)).toMatchObject({ identity: { session: operator } });
        expect(await identify(request({ cookie: "s=1" }), contract("app", "GET"))).toEqual(NOBODY);
    });
});
