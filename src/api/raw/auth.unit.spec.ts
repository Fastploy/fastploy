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
        for (const path of ["organization/set-active", "organization/accept-invitation", "sign-in/email"])
            expect((await handleAuthRequest(request(path))).status).toBe(200);
        expect((await handleAuthRequest(request("get-session", "GET"))).status).toBe(200);
        expect(mocks.handler).toHaveBeenCalledTimes(4);
    });

    it("refuses the organization plugin's other changes, which skip Fastploy's own rules", async () => {
        for (const path of ["organization/remove-member", "organization/update-member-role", "organization/update"]) {
            const response = await handleAuthRequest(request(path));
            expect(response.status).toBe(404);
        }
        expect(mocks.handler).not.toHaveBeenCalled();
    });
});
