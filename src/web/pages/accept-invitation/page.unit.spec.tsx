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
    expect(api.calls.find(({ contract }) => contract === appContracts.getInvitation)?.query).toEqual({ id: "inv-1" });
});

it("sends a signed-out person to sign in or sign up and come back", async () => {
    api.answer(appContracts.getMe, new ApiProblem(401, {}));
    renderPage("inv-2");
    const link = await screen.findByRole("link", { name: "Sign in or create an account" });
    expect(link.getAttribute("href")).toBe(`/auth?callbackURL=${encodeURIComponent("/accept-invitation?id=inv-2")}`);
    expect(screen.getByText(/with ada@example.com first/)).toBeTruthy();
});

it("offers someone signed in to another account a way to switch", async () => {
    api.answer(appContracts.getMe, me("grace@example.com"));
    renderPage("inv-3");
    expect(
        await screen.findByText("This invitation is for ada@example.com, and you're signed in as grace@example.com."),
    ).toBeTruthy();
    expect(screen.getByText("switch to /accept-invitation?id=inv-3")).toBeTruthy();
    expect(screen.queryByText("accept inv-3")).toBeNull();
});

it("says an expired invitation needs resending", async () => {
    api.answer(appContracts.getInvitation, invitation({ expired: true }));
    renderPage("inv-4");
    expect(
        await screen.findByText("This invitation has expired. Ask an admin of Acme to send a new one."),
    ).toBeTruthy();
    expect(screen.queryByText("accept inv-4")).toBeNull();
});

it("says a revoked or used invitation no longer works", async () => {
    api.answer(appContracts.getInvitation, new ApiProblem(404, {}));
    renderPage("inv-5");
    expect(await screen.findByText("This invitation no longer works. Ask for a new one.")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Join an Organization" })).toBeTruthy();
});

it("says a link without an invitation isn't valid", async () => {
    renderPage();
    expect(screen.getByText("This invitation link isn't valid.")).toBeTruthy();
    await waitFor(() => expect(api.calls).toEqual([]));
});
