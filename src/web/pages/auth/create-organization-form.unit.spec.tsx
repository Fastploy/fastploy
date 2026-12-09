import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import CreateOrganizationForm from "./create-organization-form";

const assign = vi.fn();
let api: ReturnType<typeof createTestApi>;

function renderForm() {
    render(
        <api.wrapper>
            <CreateOrganizationForm />
        </api.wrapper>,
    );
}

describe("CreateOrganizationForm", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        api = createTestApi();
        vi.stubGlobal("location", { ...window.location, assign });
    });
    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

    it("creates the named Organization and opens it", async () => {
        api.answer(appContracts.createOwnOrganization, undefined);
        renderForm();
        fireEvent.change(screen.getByLabelText("Organization name (optional)"), { target: { value: "Acme" } });
        fireEvent.click(screen.getByRole("button", { name: "Create an Organization" }));
        await waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
        expect(api.calls[0]?.body).toEqual({ organizationName: "Acme" });
    });

    it("shows why it couldn't create one", async () => {
        api.answer(
            appContracts.createOwnOrganization,
            new ApiProblem(400, { detail: "You already belong to an Organization." }),
        );
        renderForm();
        fireEvent.click(screen.getByRole("button", { name: "Create an Organization" }));
        expect(await screen.findByText("You already belong to an Organization.")).toBeTruthy();
        expect(assign).not.toHaveBeenCalled();
    });
});
