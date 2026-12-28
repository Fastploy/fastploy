const mocks = vi.hoisted(() => ({ handler: vi.fn() }));
vi.mock("@/server/auth/better-auth", () => ({ auth: { handler: mocks.handler } }));

import { handleAuthRequest } from "./auth";

function request(path: string, method = "POST") {
    return new Request(`https://app.fastploy.com/api/auth/${path}`, { method });
}

describe("auth endpoint", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.handler.mockResolvedValue(new Response("ok"));
    });

    it("passes the Organization changes the browser makes, and every other auth route", async () => {
        for (const path of [
            "organization/set-active",
            "organization/accept-invitation",
            "organization/reject-invitation",
            "sign-in/email",
        ])
            expect((await handleAuthRequest(request(path))).status).toBe(200);
        expect((await handleAuthRequest(request("get-session", "GET"))).status).toBe(200);
        expect(mocks.handler).toHaveBeenCalledTimes(5);
    });

    it("hands on a body of up to 1 MiB as it was sent, and refuses a larger one", async () => {
        const post = (body: string) =>
            handleAuthRequest(
                new Request("https://app.fastploy.com/api/auth/sign-in/email", {
                    method: "POST",
                    headers: { "content-type": "application/json", cookie: "a=1" },
                    body,
                }),
            );
        expect((await post('{"email":"ada@example.com"}')).status).toBe(200);
        const [handed] = mocks.handler.mock.calls[0] as [Request];
        expect([handed.method, handed.headers.get("cookie"), await handed.json()]).toEqual([
            "POST",
            "a=1",
            { email: "ada@example.com" },
        ]);
        expect((await post("x".repeat(1024 * 1024 + 1))).status).toBe(413);
        expect(mocks.handler).toHaveBeenCalledOnce();
    });

    it("refuses the organization plugin's other changes, which skip Fastploy's own rules", async () => {
        for (const path of ["organization/remove-member", "organization/update-member-role", "organization/update"]) {
            const response = await handleAuthRequest(request(path));
            expect(response.status).toBe(404);
        }
        expect(mocks.handler).not.toHaveBeenCalled();
    });
});
