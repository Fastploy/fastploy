import * as z from "zod";
import { createPrismaTestContext } from "@/__tests__/prisma-test.utils";
import { bind } from "@/api/bind";
import restApiKeyService from "@/server/auth/rest-api-key.service";
import userService from "@/server/auth/user.service";
import { defineContract } from "@/shared/api/contract";

const base = "https://fastploy.example.com";
const password = "a-long-enough-password-1234";

const whoami = defineContract({
    surface: "app",
    method: "GET",
    path: "/whoami",
    summary: "Who is signed in",
    response: z.object({ userId: z.string(), organizationId: z.string(), signedInAt: z.date() }),
    access: { kind: "signedIn" },
});
const rename = defineContract({
    surface: "app",
    method: "POST",
    path: "/organization/name",
    summary: "Rename the Organization",
    body: z.object({ name: z.string().min(1) }),
    response: z.object({ name: z.string() }),
    access: { kind: "organization", role: "admin" },
});

describe("/api/app on PostgreSQL with a Better Auth session", () => {
    const ctx = createPrismaTestContext("app-api-pipeline");
    let auth: typeof import("@/server/auth/better-auth").auth;
    let api: typeof import("@/api/app");
    let handle: (request: Request) => Promise<Response>;
    let nextIp = 1;

    // Better Auth binds the Prisma client on import, so it loads after the test database is in place.
    beforeAll(async () => {
        vi.stubEnv("PUBLIC_URL", base);
        vi.stubEnv("BETTER_AUTH_SECRET", "a-long-isolated-better-auth-testing-secret-123456");
        // Have I Been Pwned knows none of these passwords.
        vi.stubGlobal("fetch", async () => new Response("0000000000000000000000000000000000A:0"));
        ({ auth } = await import("@/server/auth/better-auth"));
        api = await import("@/api/app");
        // The pipeline reads sessions through Better Auth, so it loads after the test database too.
        const { createPipeline } = await import("@/api/pipeline");
        handle = createPipeline({
            surface: "app",
            routes: [
                bind(whoami, async ({ identity }) => ({
                    userId: identity.session.userId,
                    organizationId: identity.session.organizationId,
                    signedInAt: new Date("2026-11-24T08:00:00.000Z"),
                })),
                bind(rename, async ({ body }) => ({ name: body.name })),
            ],
        });
    });
    afterAll(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
    });

    async function signedIn(email: string) {
        const { user, organization } = await userService.registerUser(email, password, { emailVerified: true });
        const response = await auth.handler(
            new Request(`${base}/api/auth/sign-in/email`, {
                method: "POST",
                headers: { "content-type": "application/json", origin: base, "x-real-ip": `198.51.100.${nextIp++}` },
                body: JSON.stringify({ email, password }),
            }),
        );
        // Only the session token: there is no cookie cache of the session.
        const cookies = response.headers.getSetCookie().map((value) => value.split(";")[0] ?? "");
        const token = cookies.find((value) => value.includes("session_token=")) ?? "";
        return { user, organization, cookie: cookies.join("; "), token };
    }

    const get = (path: string, headers: Record<string, string> = {}) =>
        handle(new Request(`${base}/api/app${path}`, { headers }));
    /** A change the dashboard sends: JSON, from its own origin, unless `headers` say otherwise. */
    const renameOrganization = (
        cookie: string,
        headers: Record<string, string> = {},
        body = JSON.stringify({ name: "Acme" }),
    ) =>
        handle(
            new Request(`${base}/api/app/organization/name`, {
                method: "POST",
                headers: { cookie, "content-type": "application/json", origin: base, ...headers },
                body,
            }),
        );

    it("serves the signed-in person in their Organization, with dates as ISO strings", async () => {
        const owner = await signedIn("owner@example.com");

        const response = await get("/whoami", { cookie: owner.cookie });

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
            userId: owner.user.id,
            organizationId: owner.organization.id,
            signedInAt: "2026-11-24T08:00:00.000Z",
        });
    });

    it("answers 401 without a session, and once the session is revoked", async () => {
        const owner = await signedIn("revoked@example.com");
        expect((await get("/whoami")).status).toBe(401);
        expect((await get("/whoami", { cookie: owner.token })).status).toBe(200);

        await ctx.getDataAccess().client.session.deleteMany({ where: { userId: owner.user.id } });

        expect((await get("/whoami", { cookie: owner.token })).status).toBe(401);
    });

    it("refuses a REST API key, even a valid one beside a session cookie", async () => {
        const owner = await signedIn("key@example.com");
        const key = await restApiKeyService.create(owner.user.id, owner.organization.id, { name: "agent" });

        const response = await get("/whoami", { authorization: `Bearer ${key}`, cookie: owner.cookie });

        expect(response.status).toBe(401);
        expect(response.headers.get("content-type")).toBe("application/problem+json");
    });

    it("takes a JSON body, refusing another content type with 415 and an invalid body with 422", async () => {
        const owner = await signedIn("body@example.com");
        const post = (body: string, contentType: string) =>
            renameOrganization(owner.cookie, { "content-type": contentType }, body);

        expect((await post("name=Acme", "application/x-www-form-urlencoded")).status).toBe(415);
        expect((await post(JSON.stringify({ name: "" }), "application/json")).status).toBe(422);
        const saved = await post(JSON.stringify({ name: "Acme" }), "application/json");
        expect(saved.status).toBe(200);
        expect(await saved.json()).toEqual({ name: "Acme" });
    });

    it("refuses a change another site could send: a form, another origin, Origin null, or a same-site page", async () => {
        const owner = await signedIn("csrf@example.com");
        // A cross-site HTML form: no Origin is guaranteed, and it cannot send JSON.
        const form = await handle(
            new Request(`${base}/api/app/organization/name`, {
                method: "POST",
                headers: { cookie: owner.cookie, "content-type": "text/plain" },
                body: JSON.stringify({ name: "Evil" }),
            }),
        );
        expect(form.status).toBe(415);
        expect(
            (await renameOrganization(owner.cookie, { origin: "https://evil.example", "sec-fetch-site": "cross-site" }))
                .status,
        ).toBe(403);
        expect((await renameOrganization(owner.cookie, { origin: "null" })).status).toBe(403);
        expect((await renameOrganization(owner.cookie, { "sec-fetch-site": "same-site" })).status).toBe(403);
        expect((await renameOrganization(owner.cookie, { "sec-fetch-site": "none" })).status).toBe(403);
        const fromDashboard = await renameOrganization(owner.cookie, { "sec-fetch-site": "same-origin" });
        expect(fromDashboard.status).toBe(200);
    });

    it("refuses a revoked session on its very next read and change", async () => {
        const db = ctx.getDataAccess().client;
        const owner = await signedIn("revoke-changes@example.com");
        const { handleAppApiRequest } = await import("@/api/app");
        const stepUpRequest = () =>
            handleAppApiRequest(
                new Request(`${base}/api/app/operator/step-up`, {
                    method: "POST",
                    headers: { cookie: owner.cookie, "content-type": "application/json", origin: base },
                    body: JSON.stringify({ code: "123456", change: { action: "setUserBan", target: "user-2" } }),
                }),
            );
        // Every path knows the person; a customer is no operator.
        expect((await get("/whoami", { cookie: owner.cookie })).status).toBe(200);
        expect((await renameOrganization(owner.cookie)).status).toBe(200);
        expect((await stepUpRequest()).status).toBe(403);

        await db.session.deleteMany({ where: { userId: owner.user.id } });

        expect((await get("/whoami", { cookie: owner.cookie })).status).toBe(401);
        expect((await renameOrganization(owner.cookie)).status).toBe(401);
        expect((await stepUpRequest()).status).toBe(401);
    });

    it("keeps no cookie cache of the session, and clears one a browser still holds from before", async () => {
        const owner = await signedIn("no-cache@example.com");
        const sets = (response: Response) =>
            response.headers
                .getSetCookie()
                .filter((cookie) => /session_data(?:\.\d+)?=[^;]/.test(cookie) && !/max-age=0/i.test(cookie));
        expect(owner.cookie).not.toContain("session_data");
        expect(sets(await get("/whoami", { cookie: owner.cookie }))).toEqual([]);
        expect(sets(await renameOrganization(owner.cookie))).toEqual([]);

        // A copy signed before the switch to no cache, naming another Organization: ignored, and cleared.
        const stale = `${owner.cookie}; better-auth.session_data=eyJzZXNzaW9uIjp7fX0.c2lnbmF0dXJl`;
        const answer = await get("/whoami", { cookie: stale });
        expect(answer.status).toBe(200);
        await expect(answer.json()).resolves.toMatchObject({ organizationId: owner.organization.id });
        expect(sets(answer)).toEqual([]);
        expect(answer.headers.getSetCookie().join("\n")).toMatch(/session_data=;[^\n]*Max-Age=0/i);
    });

    it("moves a session whose membership was removed to the Organization the person still has, on the next read", async () => {
        const db = ctx.getDataAccess().client;
        const owner = await signedIn("removal-owner@example.com");
        const member = await signedIn("removal-member@example.com");
        const memberGroup = await db.userGroup.findFirstOrThrow({
            where: { organizationId: owner.organization.id, everyProject: true },
        });
        const membership = await db.member.create({
            data: {
                id: crypto.randomUUID(),
                createdAt: new Date(),
                organizationId: owner.organization.id,
                userId: member.user.id,
                role: "member",
                userGroupId: memberGroup.id,
            },
        });
        await db.session.updateMany({
            where: { userId: member.user.id },
            data: { activeOrganizationId: owner.organization.id },
        });
        const read = async () => (await (await get("/whoami", { cookie: member.cookie })).json()).organizationId;
        expect(await read()).toBe(owner.organization.id);

        await db.member.delete({ where: { id: membership.id } });

        expect(await read()).toBe(member.organization.id);
    });

    it("carries the refreshed session cookie Better Auth sends when a read of the database finds it near its end", async () => {
        const owner = await signedIn("refresh@example.com");
        // Better Auth extends a session once less than its expiry minus its update age is left.
        await ctx.getDataAccess().client.session.updateMany({
            where: { userId: owner.user.id },
            data: { expiresAt: new Date(Date.now() + 60 * 60 * 1000) },
        });

        const response = await get("/whoami", { cookie: owner.token });

        expect(response.status).toBe(200);
        expect(response.headers.getSetCookie().join("; ")).toContain("session_token");
    });

    it("tells a Member through /me that they read and deploy every Project, and create no Apps", async () => {
        const owner = await signedIn("me-owner@example.com");
        const db = ctx.getDataAccess().client;
        const projects = await Promise.all(
            ["Shop", "Blog"].map((name) =>
                db.project.create({ data: { name, organizationId: owner.organization.id } }),
            ),
        );
        const member = await signedIn("me-member@example.com");
        const memberGroup = await db.userGroup.findFirstOrThrow({
            where: { organizationId: owner.organization.id, everyProject: true },
        });
        await db.member.create({
            data: {
                id: crypto.randomUUID(),
                createdAt: new Date(),
                organizationId: owner.organization.id,
                userId: member.user.id,
                role: "member",
                userGroupId: memberGroup.id,
            },
        });
        await db.session.updateMany({
            where: { userId: member.user.id },
            data: { activeOrganizationId: owner.organization.id },
        });

        const response = await api.handleAppApiRequest(
            // The session's Organization changed in the database, and every read asks the database.
            new Request(`${base}/api/app/me`, { headers: { cookie: member.token } }),
        );

        expect(response.status).toBe(200);
        const me = await response.json();
        expect(me).toMatchObject({
            user: { id: member.user.id, email: "me-member@example.com" },
            organization: { id: owner.organization.id, role: "member" },
            can: { manageTeam: false, manageCompute: false, operator: null },
        });
        expect(me.organizations.map(({ id }: { id: string }) => id)).toContain(owner.organization.id);
        for (const project of projects)
            expect(me.projects[project.id]).toEqual({
                read: true,
                writeApps: true,
                createApps: false,
                deleteApps: false,
            });
    });

    it("answers a route /api/app does not have with a 404 problem", async () => {
        const owner = await signedIn("unknown@example.com");

        const response = await api.handleAppApiRequest(
            new Request(`${base}/api/app/unknown`, { headers: { cookie: owner.cookie } }),
        );

        expect(response.status).toBe(404);
        expect(response.headers.get("content-type")).toBe("application/problem+json");
    });
});
