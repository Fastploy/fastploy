import { hostname } from "node:os";
import { fakeApi, ORIGIN, run, testContext } from "../cli-test.fixture";
import { readAccount } from "../context";
import { login, logout, whoami } from "./auth";

const started = {
    device_code: "device",
    user_code: "ABCD-EFGH",
    verification_uri_complete: `${ORIGIN}/device?code=ABCD-EFGH`,
    expires_in: 600,
    interval: 5,
};

function device(...answers: object[]) {
    let poll = 0;
    return fakeApi({
        "POST /api/cli/device/code": started,
        "POST /api/cli/device/token": () => {
            const answer = answers[Math.min(poll++, answers.length - 1)];
            return "access_token" in answer ? answer : Response.json(answer, { status: 400 });
        },
    });
}

describe("login", () => {
    it("opens the approval page, waits, and keeps the key", async () => {
        const server = device(
            { error: "authorization_pending" },
            { error: "slow_down" },
            { access_token: "fp_new", organization: "Acme", email: "ada@example.com" },
        );
        const openUrl = vi.fn(async () => true);
        const context = testContext({ fetch: server.fetch, openUrl, keychain: undefined });
        context.keychain = { get: vi.fn(), set: vi.fn(), delete: vi.fn() };
        const result = await run(login, context);
        expect(result.text).toBe("Logged in to Acme as ada@example.com.");
        expect(openUrl).toHaveBeenCalledWith(started.verification_uri_complete);
        expect(context.logs[1]).toContain("ABCD-EFGH");
        expect(context.keychain.set).toHaveBeenCalledWith(ORIGIN, "fp_new");
        expect(await readAccount(context.configDir)).toEqual({
            origin: ORIGIN,
            email: "ada@example.com",
            organization: "Acme",
        });
        expect(server.calls[0].body).toMatchObject({ deviceName: hostname() });
    });

    it("stops when the person denies it or the code expires", async () => {
        const denied = testContext({ fetch: device({ error: "access_denied" }).fetch });
        await expect(run(login, denied, "--no-browser")).rejects.toMatchObject({ code: "access_denied", exitCode: 3 });
        const expired = testContext({ fetch: device({ error: "expired_token" }).fetch });
        await expect(run(login, expired)).rejects.toMatchObject({ code: "expired" });
        const slow = testContext({ fetch: device({ error: "authorization_pending" }).fetch });
        await expect(run(login, slow)).rejects.toMatchObject({ code: "expired" });
    });
});

describe("logout and whoami", () => {
    it("forgets the key and says when FASTPLOY_TOKEN still applies", async () => {
        const context = testContext({ env: { FASTPLOY_TOKEN: "ci" } });
        const result = await run(logout, context);
        expect(await context.keychain.get(ORIGIN)).toBeUndefined();
        expect(result.text).toContain("FASTPLOY_TOKEN is still set");
        expect((await run(logout, testContext())).text).not.toContain("FASTPLOY_TOKEN");
    });

    it("shows the user, Organization and the key's reach", async () => {
        const me = (key: object) => ({
            email: "ada@example.com",
            organization: { id: "org", name: "Acme" },
            organizationRole: "owner",
            key,
        });
        const server = fakeApi({
            "GET /api/v1/whoami": me({ role: "DEPLOY", projectIds: ["p1", "p2"], environmentIds: [] }),
        });
        const result = await run(whoami, testContext({ fetch: server.fetch }));
        expect(result.text).toBe(
            ["ada@example.com in Acme (owner)", "Key: deploy, 2 Projects, from login", `Fastploy: ${ORIGIN}`].join(
                "\n",
            ),
        );
        const full = fakeApi({ "GET /api/v1/whoami": me({ role: "FULL", projectIds: [], environmentIds: [] }) });
        const ci = await run(whoami, testContext({ fetch: full.fetch, env: { FASTPLOY_TOKEN: "ci" } }));
        expect(ci.text).toContain("Key: full access, every Project, from FASTPLOY_TOKEN");
        expect(ci.data).toMatchObject({ source: "FASTPLOY_TOKEN", origin: ORIGIN });
    });
});
