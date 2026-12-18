import { cleanup, render, screen, waitFor } from "@testing-library/react";

vi.mock("@/web/components/custom/fastploy-logo", () => ({ default: () => null }));
vi.mock("@/web/components/custom/switch-account-button", () => ({
    SwitchAccountButton: ({ returnTo }: { returnTo: string }) => <p>switch to {returnTo}</p>,
}));
vi.mock("./accept-invitation-client", () => ({
    default: ({ invitationId }: { invitationId: string }) => <p>accept {invitationId}</p>,
}));

import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import AcceptInvitationPage from "./page";

const invitation = (overrides: Record<string, unknown> = {}) => ({
    email: "ada@example.com",
    organizationName: "Acme",
    invitedBy: "Olivia Owner",
    role: "Member",
    members: 4,
    projects: 1,
    expired: false,
    ...overrides,
});

const me = (email: string) => ({
    user: { id: "u", email, name: "Ada", twoFactorEnabled: false },
    // The account exists, so `/me` answers, even without a membership.
    organization: null,
    organizations: [],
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

function renderPage(id?: string) {
    render(
        <api.wrapper>
            <AcceptInvitationPage />
        </api.wrapper>,
        { wrapper: createTestRouter(id ? `/accept-invitation?id=${id}` : "/accept-invitation").wrapper },
    );
}

beforeEach(() => {
    api = createTestApi();
    api.answer(appContracts.getInvitation, invitation());
    api.answer(appContracts.getMe, me("Ada@Example.com"));
});
afterEach(cleanup);

it("names the inviting Organization and lets the invited person accept", async () => {
    renderPage("inv-1");
    expect(await screen.findByText("accept inv-1")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Join Acme" })).toBeTruthy();
    expect(
        screen.getByText("Olivia Owner invited you to collaborate on Acme's Projects, Compute, and Deployments."),
    ).toBeTruthy();
    expect(screen.getByText("Role: Member · 4 teammates · 1 Project")).toBeTruthy();
    expect(api.calls.find(({ contract }) => contract === appContracts.getInvitation)?.query).toEqual({ id: "inv-1" });
});

it("sends a signed-out person to sign in or sign up and come back", async () => {
    api.answer(appContracts.getMe, new ApiProblem(401, {}));
    renderPage("inv-2");
    const back = encodeURIComponent("/accept-invitation?id=inv-2");
    const signIn = await screen.findByRole("link", { name: "Sign in to accept" });
    expect(signIn.getAttribute("href")).toBe(`/auth?callbackURL=${back}`);
    expect(screen.getByRole("link", { name: "Create account" }).getAttribute("href")).toBe(
        `/auth?tab=signup&callbackURL=${back}`,
    );
    expect(screen.getByText("ada@example.com").closest("p")?.textContent).toBe(
        "Olivia Owner invited ada@example.com to join Acme as a Member. Sign in or create an account to accept.",
    );
});

it("offers someone signed in to another account a way to switch", async () => {
    api.answer(appContracts.getMe, me("grace@example.com"));
    renderPage("inv-3");
    expect(await screen.findByRole("heading", { name: "Wrong account" })).toBeTruthy();
    expect(screen.getByText("ada@example.com")).toBeTruthy();
    expect(screen.getByText("grace@example.com")).toBeTruthy();
    expect(screen.getByText("switch to /accept-invitation?id=inv-3")).toBeTruthy();
    // Without an Organization of their own, there is nowhere to stay.
    expect(screen.queryByRole("link", { name: /^Stay on/ })).toBeNull();
    expect(screen.queryByText("accept inv-3")).toBeNull();
});

it("names a teammate for an inviter without a name", async () => {
    api.answer(appContracts.getInvitation, invitation({ invitedBy: null }));
    renderPage("inv-6");
    expect(
        await screen.findByText("A teammate invited you to collaborate on Acme's Projects, Compute, and Deployments."),
    ).toBeTruthy();
});

it("says an expired invitation needs resending, from nothing but that it expired", async () => {
    api.answer(appContracts.getInvitation, { expired: true });
    renderPage("inv-4");
    expect(
        await screen.findByText(
            "This invitation link is no longer valid or has already been used. Ask an admin to send a new invitation.",
        ),
    ).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Invitation expired" })).toBeTruthy();
    expect(screen.queryByText("accept inv-4")).toBeNull();
});

it("says a revoked or used invitation no longer works", async () => {
    api.answer(appContracts.getInvitation, new ApiProblem(404, {}));
    renderPage("inv-5");
    expect(
        await screen.findByText(
            "This invitation was withdrawn or has already been used. Ask an admin to send a new one.",
        ),
    ).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Invitation no longer works" })).toBeTruthy();
});

it("says a link without an invitation isn't valid", async () => {
    renderPage();
    expect(await screen.findByRole("heading", { name: "Invitation link not valid" })).toBeTruthy();
    await waitFor(() =>
        expect(api.calls.filter(({ contract }) => contract === appContracts.getInvitation)).toEqual([]),
    );
});
