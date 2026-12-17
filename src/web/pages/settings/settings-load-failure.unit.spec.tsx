import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ComponentType } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { keys } from "@/shared/api/keys";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import AccountPage from "./account/page";
import IntegrationsPage from "./integrations/page";
import NotificationsPage from "./notifications/page";
import TeamPage from "./team/page";

const me = {
    user: { id: "u", email: "a@example.com", name: "A", twoFactorEnabled: false },
    organization: { id: "org-1", name: "Northwind", role: "admin" },
    organizations: [{ id: "org-1", name: "Northwind" }],
    platformRole: null,
    can: {
        manageOrganization: true,
        manageTeam: true,
        manageIntegrations: true,
        manageCompute: true,
        manageDomains: true,
        accessBackups: true,
        operator: null,
    },
    projects: {},
    apps: {},
};

afterEach(cleanup);

const pages: [string, ComponentType, (api: ReturnType<typeof createTestApi>, failure: ApiProblem) => void][] = [
    ["Account and security", AccountPage, (api, failure) => api.answer(appContracts.getAccount, failure)],
    ["Team", TeamPage, (api, failure) => api.answer(appContracts.getTeam, failure)],
    ["Notifications", NotificationsPage, (api, failure) => api.answer(appContracts.getNotifications, failure)],
    [
        "Integrations",
        IntegrationsPage,
        (api, failure) => {
            api.answer(appContracts.getIntegrations, failure);
            api.answer(appContracts.getCloudflare, failure);
            api.answer(appContracts.getZeeliVault, failure);
        },
    ],
];

it.each(pages)("shows why %s could not load instead of loading forever", async (_title, Page, fail) => {
    const api = createTestApi();
    api.answer(appContracts.getMe, me);
    fail(api, new ApiProblem(500, { detail: "boom" }));
    render(
        <api.wrapper>
            <TooltipProvider>
                <Page />
            </TooltipProvider>
        </api.wrapper>,
        { wrapper: createTestRouter().wrapper },
    );

    expect(await screen.findByText("Something failed on our side. Try again.")).toBeTruthy();
});

it("keeps loaded content when a later read fails", async () => {
    const api = createTestApi();
    api.answer(appContracts.getMe, me);
    api.answer(appContracts.getAccount, { emailAvailable: false });
    api.answer(appContracts.listApiKeys, { apiKeys: [], projects: [] });
    render(
        <api.wrapper>
            <TooltipProvider>
                <AccountPage />
            </TooltipProvider>
        </api.wrapper>,
        { wrapper: createTestRouter().wrapper },
    );
    expect(await screen.findByRole("heading", { name: "Profile" })).toBeTruthy();

    api.answer(appContracts.getAccount, new ApiProblem(500, { detail: "boom" }));
    await act(() => api.queryClient.refetchQueries());
    await waitFor(() => expect(api.queryClient.getQueryState(keys.of(appContracts.getAccount))?.status).toBe("error"));

    expect(screen.getByRole("heading", { name: "Profile" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "API keys" })).toBeTruthy();
    expect(screen.queryByText("Something failed on our side. Try again.")).toBeNull();
});
