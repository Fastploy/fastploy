import { render, screen, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";
import { SettingsFrame } from "./settings-frame";

const can = {
    manageOrganization: false,
    manageTeam: false,
    manageIntegrations: false,
    manageCompute: false,
    manageDomains: false,
    accessBackups: false,
    operator: null,
};
const me = (role: string, manageOrganization: boolean) => ({
    user: { id: "u", email: "a@example.com", name: "A", twoFactorEnabled: false },
    organization: { id: "org-1", name: "Acme", role },
    organizations: [{ id: "org-1", name: "Acme" }],
    platformRole: null,
    can: { ...can, manageOrganization, manageTeam: manageOrganization },
    projects: {},
    apps: {},
});

describe("SettingsFrame", () => {
    it("shows a Member no Organization group, only their account, API keys and the CLI", async () => {
        const api = createTestApi();
        api.answer(appContracts.getMe, me("member", false));
        render(
            <api.wrapper>
                <SettingsFrame>
                    <p>Account page</p>
                </SettingsFrame>
            </api.wrapper>,
            { wrapper: createTestRouter("/settings/account").wrapper },
        );
        await waitFor(() => expect(api.calls).toHaveLength(1));
        expect(screen.queryByRole("link", { name: "General" })).toBeNull();
        expect(screen.queryByRole("link", { name: "Team" })).toBeNull();
        expect(screen.getByRole("link", { name: "Account and security" }).getAttribute("aria-current")).toBe("page");
        expect(screen.getByRole("link", { name: "API keys" }).getAttribute("href")).toBe("/settings/api-keys");
        expect(screen.getByRole("link", { name: "CLI" }).getAttribute("href")).toBe("/settings/cli");
        expect(screen.getByText("Account page")).toBeTruthy();
    });

    it("shows an admin the Organization's settings", async () => {
        const api = createTestApi();
        api.answer(appContracts.getMe, me("admin", true));
        render(
            <api.wrapper>
                <SettingsFrame>
                    <p>Account page</p>
                </SettingsFrame>
            </api.wrapper>,
            { wrapper: createTestRouter("/settings/account").wrapper },
        );
        await waitFor(() => expect(screen.getByRole("link", { name: "General" })).toBeTruthy());
        expect(screen.getByRole("link", { name: "Team" })).toBeTruthy();
    });
});
