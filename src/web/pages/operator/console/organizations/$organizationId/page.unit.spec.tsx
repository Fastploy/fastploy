import { act, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({ members: vi.fn(), state: vi.fn() }));
vi.mock("@/web/components/breadcrumbs-setter", () => ({ default: () => null }));
vi.mock("./organization-members", () => ({
    OrganizationMembers: (props: unknown) => {
        mocks.members(props);
        return null;
    },
    OrganizationStateAction: (props: unknown) => {
        mocks.state(props);
        return <button type="button">State action</button>;
    },
}));

import { operatorMe, renderConsole } from "@/__tests__/operator-console-test.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import OperatorOrganizationDetailPage from "./page";

const organization = {
    id: "org-1",
    name: "Acme",
    slug: "acme",
    platformStatus: "ACTIVE",
    suspendedAt: null,
    suspendedReason: null,
    createdAt: new Date("2020-01-01T00:00:00Z"),
    members: [
        {
            id: "member-1",
            role: "owner",
            createdAt: new Date("2020-01-01T00:00:00Z"),
            user: { id: "u", name: "Ada", email: "ada@example.com", sessions: 1 },
        },
    ],
    counts: { members: 3, compute: 2, projects: 5, environments: 7, restApiKeys: 11 },
};

async function renderPage(answer: unknown, me = operatorMe()) {
    const Routing = createTestRouter("/operator/organizations/org-1").wrapper;
    return act(async () =>
        renderConsole(
            <Routing>
                <OperatorOrganizationDetailPage organizationId="org-1" />
            </Routing>,
            {
                me,
                answer: (api) => api.answer(appContracts.getOperatorOrganization, answer),
            },
        ),
    );
}

beforeEach(() => vi.resetAllMocks());

it("shows an active Organization with its resources and state action for managers", async () => {
    const { api } = await renderPage(organization);
    expect(await screen.findByText("State action")).toBeTruthy();
    expect(api.calls.find(({ contract }) => contract === appContracts.getOperatorOrganization)?.params).toEqual({
        organizationId: "org-1",
    });
    expect(screen.getByRole("heading", { name: "Acme Active" })).toBeTruthy();
    expect(screen.queryByText(/Suspended/)).toBeNull();
    for (const count of ["3", "2", "5", "7", "11"]) expect(screen.getByText(count)).toBeTruthy();
    expect(mocks.state).toHaveBeenCalledWith({
        organization: { id: "org-1", name: "Acme", platformStatus: "ACTIVE" },
    });
    expect(mocks.members).toHaveBeenLastCalledWith({
        data: [expect.objectContaining({ id: "member-1" })],
        canManage: true,
    });
});

it("explains a suspension and hides management without two-factor", async () => {
    await renderPage(
        {
            ...organization,
            platformStatus: "SUSPENDED",
            suspendedAt: new Date("2021-01-01T00:00:00Z"),
            suspendedReason: "Abuse report",
        },
        operatorMe({ twoFactorEnabled: false }),
    );
    expect(await screen.findByText(/Suspended since/)).toBeTruthy();
    expect(screen.getByText(/Abuse report/)).toBeTruthy();
    expect(screen.queryByText("State action")).toBeNull();
    expect(mocks.members).toHaveBeenLastCalledWith(expect.objectContaining({ canManage: false }));
});

it("falls back when a suspension has no date or reason", async () => {
    await renderPage({ ...organization, platformStatus: "SUSPENDED" });
    expect(await screen.findByText("Suspended: no reason recorded")).toBeTruthy();
    expect(screen.queryByText(/Suspended since/)).toBeNull();
});

it("says the Organization was not found", async () => {
    await renderPage(new ApiProblem(404, { detail: "Not found" }));
    await waitFor(() => expect(screen.getByText(/not found/i)).toBeTruthy());
});
