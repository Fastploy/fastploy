import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import { pollCliLogin as pollLogin, startCliLogin as startLogin } from "@/api/raw/cli-device";
import { handleApiV1Request } from "@/api/v1/api-index";
import cliDeviceAuthorizationService from "@/server/auth/cli-device-authorization.service";
import userService from "@/server/auth/user.service";

const post = (handler: (request: Request) => Promise<Response>, body: unknown, ip = "203.0.113.7") =>
    handler(
        new Request("http://fastploy.test/api/cli/device", {
            method: "POST",
            headers: { "content-type": "application/json", "x-real-ip": ip },
            body: JSON.stringify(body),
        }),
    );

describe("CLI device login", () => {
    const dbCtx = createPrismaTestContext("cli-device-login");
    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "test-better-auth-secret");
        vi.stubEnv("PUBLIC_URL", "https://app.fastploy.test");
    });

    it("gives the terminal a scoped REST API key once, after a person approves its code", async () => {
        const { user, organization } = await userService.registerUser(
            `cli-${crypto.randomUUID()}@example.com`,
            "test-password",
        );
        const compute = await dbCtx.getDataAccess().client.compute.create({
            data: { organizationId: organization.id, name: "Compute", status: "READY" },
        });
        const { project } = await createTestProjectAndEnvironment("Shop", organization.id, compute.id);

        const started = await (await post(startLogin, { deviceName: "work-laptop" })).json();
        expect(started).toMatchObject({
            verification_uri: "https://app.fastploy.test/device",
            verification_uri_complete: `https://app.fastploy.test/device?code=${started.user_code}`,
            interval: 5,
            expires_in: 600,
        });
        expect(started.user_code).toMatch(/^[B-Z]{4}-[B-Z]{4}$/);

        const pending = await post(pollLogin, { device_code: started.device_code });
        expect(pending.status).toBe(400);
        expect(await pending.json()).toEqual({ error: "authorization_pending" });
        const tooSoon = await post(pollLogin, { device_code: started.device_code });
        expect(await tooSoon.json()).toEqual({ error: "slow_down" });

        const typed = started.user_code.toLowerCase().replace("-", " ");
        await expect(cliDeviceAuthorizationService.getPending(typed)).resolves.toMatchObject({
            deviceName: "work-laptop",
        });
        await cliDeviceAuthorizationService.approve(typed, user.id, organization.id, {
            role: "DEPLOY",
            projectIds: [project.id],
        });
        await expect(cliDeviceAuthorizationService.getPending(started.user_code)).resolves.toBeNull();

        const issued = await post(pollLogin, { device_code: started.device_code });
        expect(issued.status).toBe(200);
        const token = await issued.json();
        expect(token).toMatchObject({ token_type: "Bearer", organization: organization.name, email: user.email });
        const again = await post(pollLogin, { device_code: started.device_code });
        expect(await again.json()).toEqual({ error: "invalid_grant" });

        const key = await dbCtx
            .getDataAccess()
            .client.restApiKey.findFirstOrThrow({ where: { userId: user.id, source: "CLI" } });
        expect(key).toMatchObject({ name: "CLI on work-laptop", role: "DEPLOY", projectIds: [project.id] });
        expect(key.expiresAt?.getTime()).toBeGreaterThan(Date.now() + 89 * 24 * 60 * 60 * 1000);
        const projects = await handleApiV1Request(
            new Request("http://fastploy.test/api/v1/projects", {
                headers: { authorization: `Bearer ${token.access_token}` },
            }),
        );
        expect((await projects.json()).map((listed: { id: string }) => listed.id)).toEqual([project.id]);
    });

    it("tells the terminal when a person denies the login or it expires", async () => {
        const denied = await (await post(startLogin, {}, "203.0.113.8")).json();
        await cliDeviceAuthorizationService.deny(denied.user_code);
        expect(await (await post(pollLogin, { device_code: denied.device_code }, "203.0.113.8")).json()).toEqual({
            error: "access_denied",
        });
        await expect(cliDeviceAuthorizationService.deny(denied.user_code)).rejects.toThrow(
            "expired or was already used",
        );

        const expired = await (await post(startLogin, {}, "203.0.113.8")).json();
        await dbCtx.getDataAccess().client.cliDeviceAuthorization.updateMany({
            where: { userCode: expired.user_code },
            data: { expiresAt: new Date(Date.now() - 1000) },
        });
        expect(await (await post(pollLogin, { device_code: expired.device_code }, "203.0.113.8")).json()).toEqual({
            error: "expired_token",
        });
        expect((await post(pollLogin, {}, "203.0.113.8")).status).toBe(400);
    });
});
