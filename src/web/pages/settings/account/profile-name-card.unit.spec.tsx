const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { appContracts } from "@/shared/contracts/app";
import ProfileSection from "./profile-name-card";

function renderSection(api = createTestApi()) {
    render(
        <api.wrapper>
            <ProfileSection name="Maya" email="me@example.com" emailAvailable />
        </api.wrapper>,
    );
    return api;
}

describe("Profile section", () => {
    afterEach(() => {
        cleanup();
        vi.clearAllMocks();
    });

    it("sends an email change from its dialog, not the profile's name", async () => {
        const api = renderSection();
        api.answer(appContracts.saveProfileName, undefined);
        api.answer(appContracts.requestEmailChange, { message: "Approve the change from your current inbox." });
        fireEvent.click(screen.getByRole("button", { name: "Change" }));
        fireEvent.change(await screen.findByLabelText("New email"), { target: { value: "new@example.com" } });
        fireEvent.click(screen.getByRole("button", { name: "Change email" }));
        await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Approve the change from your current inbox."));
        expect(api.calls.map(({ contract }) => contract)).toEqual([appContracts.requestEmailChange]);
        expect(api.calls[0]?.body).toEqual({ newEmail: "new@example.com" });
    });

    it("saves a changed name with Save", async () => {
        const api = renderSection();
        api.answer(appContracts.saveProfileName, undefined);
        fireEvent.change(screen.getByLabelText("Full name"), { target: { value: "Maya Okafor" } });
        fireEvent.click(await screen.findByRole("button", { name: "Save" }));
        await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Name saved"));
        expect(api.calls[0]?.body).toEqual({ name: "Maya Okafor" });
    });
});
