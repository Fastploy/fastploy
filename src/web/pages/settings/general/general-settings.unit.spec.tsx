const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { GeneralSettings } from "./general-settings";

const can = {
    manageOrganization: true,
    manageTeam: true,
    manageIntegrations: true,
    manageCompute: true,
    manageDomains: true,
    accessBackups: true,
    operator: null,
};
const me = (name: string, manageOrganization = true) => ({
    user: { id: "u", email: "a@example.com", name: "A", twoFactorEnabled: false },
    organization: { id: "org-1", name, role: manageOrganization ? "admin" : "member" },
    organizations: [{ id: "org-1", name }],
    platformRole: null,
    can: { ...can, manageOrganization },
    projects: {},
    apps: {},
});

function renderGeneral(api: ReturnType<typeof createTestApi>) {
    return render(
        <api.wrapper>
            <GeneralSettings />
        </api.wrapper>,
        { wrapper: createTestRouter().wrapper },
    );
}

describe("General settings", () => {
    it("renames the Organization through the API and reads /me again, so the new name shows everywhere", async () => {
        const api = createTestApi();
        let name = "Acme";
        api.answer(appContracts.getMe, () => me(name));
        api.answer(appContracts.saveOrganizationName, ({ body }) => {
            name = (body as { name: string }).name;
            return { name };
        });
        renderGeneral(api);
        const field = await screen.findByLabelText("Organization name");
        expect((field as HTMLInputElement).value).toBe("Acme");
        fireEvent.change(field, { target: { value: "Initech" } });
        fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
        await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Organization renamed", expect.anything()));
        expect(api.calls.filter(({ contract }) => contract === appContracts.saveOrganizationName)[0]?.body).toEqual({
            name: "Initech",
        });
        await waitFor(() =>
            expect(api.calls.filter(({ contract }) => contract === appContracts.getMe)).toHaveLength(2),
        );
    });

    it("puts a refused name under the field", async () => {
        const api = createTestApi();
        api.answer(appContracts.getMe, me("Acme"));
        api.answer(
            appContracts.saveOrganizationName,
            new ApiProblem(422, {
                detail: "Check the highlighted fields.",
                errors: { name: ["Use at most 64 characters."] },
            }),
        );
        renderGeneral(api);
        fireEvent.change(await screen.findByLabelText("Organization name"), { target: { value: "Initech" } });
        fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
        await waitFor(() => expect(screen.getByText("Use at most 64 characters.")).toBeTruthy());
    });

    it("shows No access to someone who does not manage the Organization", async () => {
        const api = createTestApi();
        api.answer(appContracts.getMe, me("Acme", false));
        renderGeneral(api);
        await waitFor(() => expect(screen.getByText("No access")).toBeTruthy());
        expect(screen.queryByLabelText("Organization name")).toBeNull();
    });
});
