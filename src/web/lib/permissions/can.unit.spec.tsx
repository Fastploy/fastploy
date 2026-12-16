import { act, cleanup, render, screen } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";
import { NoAccess } from "./can";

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

async function renderNoAccess(answer: unknown) {
    const api = createTestApi();
    api.answer(appContracts.getMe, answer);
    await act(async () => {
        render(
            <api.wrapper>
                <NoAccess />
            </api.wrapper>,
            { wrapper: createTestRouter("/settings/team").wrapper },
        );
    });
}

afterEach(cleanup);

describe("NoAccess", () => {
    it("names the Organization the page is refused in, and the ways on", async () => {
        await renderNoAccess(me({ id: "org-1", name: "Acme", role: "member" }));
        expect(screen.getByRole("heading", { name: "No access" })).toBeTruthy();
        expect((await screen.findByText("Acme")).closest("p")?.textContent).toBe(
            "You don't have permission to view this page in Acme. Ask an Organization admin for access.",
        );
        expect(screen.getByRole("link", { name: "Back to Overview" }).getAttribute("href")).toBe("/");
        expect(screen.getByRole("link", { name: "Account and security" }).getAttribute("href")).toBe(
            "/settings/account",
        );
    });

    it("says it without an Organization, such as for an operator", async () => {
        await renderNoAccess(me(null));
        expect(
            await screen.findByText(
                "You don't have permission to view this page. Ask an Organization admin for access.",
            ),
        ).toBeTruthy();
    });
});
