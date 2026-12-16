import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { useCommandPalette } from "@/web/lib/states/zustand.states";
import NotFound from "./not-found";

const me = {
    user: { id: "u", email: "ada@example.com", name: "Ada", twoFactorEnabled: false },
    organization: { id: "org-1", name: "Acme", role: "owner" },
    organizations: [{ id: "org-1", name: "Acme" }],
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

async function renderAt(path: string, answer: unknown) {
    const api = createTestApi();
    api.answer(appContracts.getMe, answer);
    await act(async () => {
        render(
            <api.wrapper>
                <NotFound />
            </api.wrapper>,
            { wrapper: createTestRouter(path).wrapper },
        );
    });
}

afterEach(cleanup);

describe("NotFound", () => {
    it("names the path asked for, searches with the palette, and offers the way back", async () => {
        await renderAt("/projects/gone", me);
        expect(screen.getByRole("heading", { name: "This page isn't here" })).toBeTruthy();
        expect(screen.getByText("/projects/gone")).toBeTruthy();
        fireEvent.click(await screen.findByRole("button", { name: /Search Apps, Projects and pages/ }));
        expect(useCommandPalette.getState().isOpen).toBe(true);
        expect(screen.getByRole("link", { name: "Back to Overview" }).getAttribute("href")).toBe("/");
        expect(screen.getByRole("link", { name: "Projects" }).getAttribute("href")).toBe("/projects");
        expect(screen.getByRole("link", { name: "Docs" }).getAttribute("href")).toBe("/docs");
    });

    it("leaves the search out for a visitor, who has no palette", async () => {
        await renderAt("/nowhere", new ApiProblem(401, {}));
        expect(screen.getByText("/nowhere")).toBeTruthy();
        expect(screen.queryByRole("button", { name: /Search/ })).toBeNull();
    });
});
