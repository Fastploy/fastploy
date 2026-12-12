const mocks = vi.hoisted(() => ({ admin: vi.fn(), complete: vi.fn(), authorize: vi.fn() }));
vi.mock("./callback.utils", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./callback.utils")>()),
    callbackAdmin: mocks.admin,
}));
vi.mock("@/server/connections/github-app.service", async (importOriginal) => {
    const original = await importOriginal<typeof import("@/server/connections/github-app.service")>();
    return { ...original, default: { completeInstallation: mocks.complete, completeAuthorization: mocks.authorize } };
});

import { GitHubConnectError } from "@/server/connections/github-app.service";
import { githubCallback as GET } from "./github-callback";

const callback = (query: string) =>
    GET(new Request(`https://app.fastploy.test/api/v1/integrations/github/oauth/callback?${query}`));
const outcome = async (query: string) =>
    new URL((await callback(query)).headers.get("location") ?? "").searchParams.get("github");
const complete = `code=abc&state=${"s".repeat(40)}&installation_id=456`;

beforeEach(() => {
    vi.clearAllMocks();
    mocks.admin.mockResolvedValue({ userId: "user-1", organizationId: "org-1" });
});

it("links the installation and says so", async () => {
    mocks.complete.mockResolvedValue({});
    expect(await outcome(complete)).toBe("connected");
    expect(mocks.complete).toHaveBeenCalledWith({
        state: "s".repeat(40),
        code: "abc",
        installationId: "456",
        userId: "user-1",
        redirectUri: "https://app.fastploy.test/api/v1/integrations/github/oauth/callback",
    });
    expect(mocks.authorize).not.toHaveBeenCalled();
});

it("after GitHub's user authorization, links what the person may link, or sends them to install the GitHub App", async () => {
    const authorized = `code=abc&state=${"s".repeat(40)}`;
    mocks.authorize.mockResolvedValueOnce({});
    expect(await outcome(authorized)).toBe("connected");
    expect(mocks.authorize).toHaveBeenCalledWith({
        state: "s".repeat(40),
        code: "abc",
        userId: "user-1",
        redirectUri: "https://app.fastploy.test/api/v1/integrations/github/oauth/callback",
    });
    const installUrl = "https://github.com/apps/fastploy/installations/new?state=next";
    mocks.authorize.mockResolvedValueOnce({ installUrl });
    expect((await callback(authorized)).headers.get("location")).toBe(installUrl);
    expect(mocks.complete).not.toHaveBeenCalled();
});

it("names each reason a request cannot link, instead of one failure for all", async () => {
    expect(await outcome("setup_action=request&state=x")).toBe("requested");
    expect(await outcome("state=x")).toBe("invalid");
    mocks.complete.mockRejectedValueOnce(new GitHubConnectError("other-organization", "taken"));
    expect(await outcome(complete)).toBe("other-organization");
    mocks.complete.mockRejectedValueOnce(new Error("GitHub request failed with status 502."));
    expect(await outcome(complete)).toBe("failed");
});

it("sends a signed-out visitor to sign in and back, keeping the installation", async () => {
    mocks.admin.mockResolvedValue(Response.redirect("https://app.fastploy.test/auth?callbackURL=%2Fback", 307));
    const response = await callback(complete);
    expect(response.headers.get("location")).toBe("https://app.fastploy.test/auth?callbackURL=%2Fback");
    expect(mocks.complete).not.toHaveBeenCalled();
});
