import { act, cleanup, render, screen, waitFor } from "@testing-library/react";

vi.mock("@/web/components/custom/fastploy-logo", () => ({ default: () => null }));
vi.mock("@/web/components/custom/switch-account-button", () => ({
    SwitchAccountButton: ({ returnTo }: { returnTo: string }) => <p>switch to {returnTo}</p>,
}));
vi.mock("./login-form", () => ({
    default: ({ callbackUrl }: { callbackUrl: string }) => <p>sign in to {callbackUrl}</p>,
}));
vi.mock("./create-organization-form", () => ({ default: () => <form aria-label="Create an Organization" /> }));
vi.mock("./register-form", () => ({
    default: ({ invited }: { invited?: boolean }) => <p>{invited ? "invited sign-up" : "sign-up"}</p>,
}));

import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import AuthPage from "./page";

const me = (organization: { id: string; name: string; role: string } | null) => ({
    user: { id: "u", email: "ada@example.com", name: "Ada", twoFactorEnabled: false },
    organization,
    organizations: organization ? [organization] : [],
    platformRole: null,
    can: {
        manageOrganization: false,
        manageTeam: false,
        manageIntegrations: false,
        manageCompute: false,
        manageDomains: false,
        accessBackups: false,
        operator: null,
    },
    projects: {},
    apps: {},
});

let api: ReturnType<typeof createTestApi>;
let routing: ReturnType<typeof createTestRouter>;

async function renderPage(callbackURL?: string, at?: string) {
    routing = createTestRouter(at ?? (callbackURL ? `/auth?callbackURL=${encodeURIComponent(callbackURL)}` : "/auth"));
    await act(async () => {
        render(
            <api.wrapper>
                <AuthPage />
            </api.wrapper>,
            { wrapper: routing.wrapper },
        );
    });
}

beforeEach(() => {
    vi.clearAllMocks();
    api = createTestApi();
    api.answer(appContracts.getMe, new ApiProblem(401, {}));
});
afterEach(cleanup);

it("sends someone signed in on to where they were going", async () => {
    api.answer(appContracts.getMe, me({ id: "org-1", name: "Acme", role: "owner" }));
    api.answer(appContracts.listOwnInvitations, []);
    await renderPage("/projects");
    await waitFor(() => expect(routing.navigate).toHaveBeenCalledWith(expect.objectContaining({ href: "/projects" })));
});

it("offers sign-in that leads back to an invitation, and sign-up into it", async () => {
    await renderPage("/accept-invitation?id=inv-1");
    expect(await screen.findByText("sign in to /accept-invitation?id=inv-1")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Create account" })).toBeTruthy();
    await waitFor(() => expect(api.calls).toHaveLength(1));
    expect(routing.navigate).not.toHaveBeenCalled();
});

it("opens Create account when the link asks for it, as an invitation's does", async () => {
    await renderPage(undefined, "/auth?tab=signup&callbackURL=%2Faccept-invitation%3Fid%3Dinv-1");
    expect((await screen.findByRole("tab", { name: "Create account" })).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("invited sign-up")).toBeTruthy();
    expect(document.title).toBe("Create account · Fastploy");
});

it("never continues to another site", async () => {
    await renderPage("https://evil.example/");
    expect(await screen.findByText("sign in to /")).toBeTruthy();
});

it("points someone signed in without an Organization to their invitations, or another account", async () => {
    api.answer(appContracts.getMe, me(null));
    api.answer(appContracts.listOwnInvitations, [{ id: "inv-1", organizationName: "Acme" }]);
    await renderPage();
    expect(await screen.findByText("No Organization yet")).toBeTruthy();
    expect(screen.getByText(/Signed in as ada@example.com/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Join Acme" }).getAttribute("href")).toBe("/accept-invitation?id=inv-1");
    expect(screen.getByText("switch to /")).toBeTruthy();
    expect(screen.queryByRole("form", { name: "Create an Organization" })).toBeNull();
});

it("tells someone without an Organization or invitation whom to ask", async () => {
    api.answer(appContracts.getMe, me(null));
    api.answer(appContracts.listOwnInvitations, []);
    await renderPage();
    expect(
        await screen.findByText(/Ask an admin of the Organization you work with to invite you, or create your own./),
    ).toBeTruthy();
    expect(screen.getByRole("form", { name: "Create an Organization" })).toBeTruthy();
});

it("says the email is verified where the verification link lands, and still leads on to the invitation", async () => {
    await renderPage(undefined, "/auth?verified=1&callbackURL=%2Faccept-invitation%3Fid%3Dinv-1");
    expect((await screen.findByRole("status")).textContent).toBe("Email verified. Sign in to continue.");
    expect(screen.getByText("sign in to /accept-invitation?id=inv-1")).toBeTruthy();
});

it("says why a verification link failed and how to get a new one", async () => {
    await renderPage(undefined, "/auth?verified=1&error=TOKEN_EXPIRED");
    expect((await screen.findByRole("alert")).textContent).toBe(
        "This verification link expired or is not valid. Sign in, or change your email again, to get a new one.",
    );
    expect(screen.queryByText("Email verified. Sign in to continue.")).toBeNull();
});

it("says nothing about verification on a plain visit", async () => {
    await renderPage();
    await screen.findByRole("tab", { name: "Sign in" });
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
});
