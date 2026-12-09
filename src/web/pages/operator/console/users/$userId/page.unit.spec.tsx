import { act, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({ management: vi.fn() }));
vi.mock("@/web/components/breadcrumbs-setter", () => ({ default: () => null }));
vi.mock("./user-management", () => ({
    UserManagement: (props: unknown) => {
        mocks.management(props);
        return null;
    },
}));

import { operatorMe, renderConsole } from "@/__tests__/operator-console-test.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import OperatorUserDetailPage from "./page";

const past = new Date("2020-01-01T00:00:00Z");
const future = new Date(Date.now() + 60 * 60 * 1000);
const user = {
    id: "user-1",
    name: "Ada Lovelace",
    email: "ada@example.com",
    role: "platform_support",
    banned: false,
    emailVerified: true,
    twoFactorEnabled: true,
    deletedAt: null,
    createdAt: past,
    accounts: [{ id: "account-1", providerId: "github" }],
    members: [
        {
            id: "member-1",
            role: "owner",
            organization: { id: "org-1", name: "Acme", slug: "acme", platformStatus: "ACTIVE" },
        },
    ],
    // The service returns only sessions that haven't expired.
    sessions: [
        { id: "s-1", userAgent: "Firefox", ipAddress: "10.0.0.1", updatedAt: past, expiresAt: future },
        { id: "s-2", userAgent: null, ipAddress: null, updatedAt: past, expiresAt: future },
    ],
};
/** The page's text once the account loaded, as the given operator. */
async function render(answer: unknown, me = operatorMe({ platformRole: "platform_owner" })) {
    const Routing = createTestRouter("/operator/users/user-1").wrapper;
    const { api, view } = await act(async () =>
        renderConsole(
            <Routing>
                <OperatorUserDetailPage userId="user-1" />
            </Routing>,
            {
                me,
                answer: (fake) => fake.answer(appContracts.getOperatorUser, answer),
            },
        ),
    );
    await waitFor(() => expect(view.container.querySelector("h1")).toBeTruthy());
    return { api, html: view.container.innerHTML };
}

beforeEach(() => vi.resetAllMocks());

it("shows an active account with its memberships, sessions and management permissions", async () => {
    const { api, html } = await render(user);
    expect(api.calls.find(({ contract }) => contract === appContracts.getOperatorUser)?.params).toEqual({
        userId: "user-1",
    });
    for (const text of ["Ada Lovelace", "ada@example.com", "Active", "Verified", "Platform support", "Acme"]) {
        expect(html).toContain(text);
    }
    expect(html).toContain("Firefox");
    expect(html).toContain("Unknown device");
    expect(html).toContain("10.0.0.1");
    expect(screen.getByRole("heading", { name: "Active sessions" })).toBeTruthy();
    expect(html).toContain("GitHub");
    expect(html).toContain('href="/operator/organizations/org-1"');
    expect(mocks.management).toHaveBeenCalledWith({
        user: {
            id: "user-1",
            email: "ada@example.com",
            banned: false,
            emailVerified: true,
            twoFactorEnabled: true,
            sessions: 2,
        },
        canManage: true,
        isOwner: true,
        isSelf: false,
    });
});

it("shows a suspended account without credentials, memberships or sessions", async () => {
    const { html } = await render(
        {
            ...user,
            role: "user",
            banned: true,
            emailVerified: false,
            twoFactorEnabled: null,
            accounts: [],
            members: [],
            sessions: [],
        },
        operatorMe({ platformRole: "platform_support" }),
    );
    for (const text of ["Suspended", "Not verified", "None"]) expect(html).toContain(text);
    // Empty sections show the shared empty state.
    expect(screen.getByText("Not in any Organization").closest(".border-dashed")).toBeTruthy();
    expect(screen.getByText("No active sessions").closest(".border-dashed")).toBeTruthy();
    // A read-only role has nothing to manage, so the section is left out.
    expect(screen.queryByRole("heading", { name: "Manage" })).toBeNull();
    expect(mocks.management).not.toHaveBeenCalled();
});

it("hides the identity of a deleted account", async () => {
    const { html } = await render({ ...user, deletedAt: past });
    expect(html).toContain("Deleted account");
    expect(html).toContain("Only an anonymous record remains for the audit log.");
    expect(html).toContain("Deleted");
    expect(html).not.toContain("Ada Lovelace");
    expect(mocks.management).not.toHaveBeenCalled();
});

it("says an unknown user was not found", async () => {
    const Routing = createTestRouter("/operator/users/missing").wrapper;
    await act(async () =>
        renderConsole(
            <Routing>
                <OperatorUserDetailPage userId="missing" />
            </Routing>,
            {
                answer: (fake) =>
                    fake.answer(appContracts.getOperatorUser, new ApiProblem(404, { detail: "Not found" })),
            },
        ),
    );
    await waitFor(() => expect(screen.getByText(/not found/i)).toBeTruthy());
});
