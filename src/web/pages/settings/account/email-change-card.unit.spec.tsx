const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import EmailChangeRow from "./email-change-card";

function renderCard(emailAvailable: boolean, api = createTestApi()) {
    render(
        <api.wrapper>
            <EmailChangeRow email="me@example.com" emailAvailable={emailAvailable} />
        </api.wrapper>,
    );
    return api;
}

async function requestChange(newEmail: string) {
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    fireEvent.change(await screen.findByLabelText("New email"), { target: { value: newEmail } });
    fireEvent.click(screen.getByRole("button", { name: "Change email" }));
}

describe("Email change card", () => {
    afterEach(() => {
        cleanup();
        vi.clearAllMocks();
    });

    it("explains that a change needs email delivery and offers no form without it", () => {
        renderCard(false);
        expect(screen.getByText("me@example.com · Email changes aren't available yet.")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Change" })).toBeNull();
    });

    it("asks for the new address and shows where to approve it", async () => {
        const api = renderCard(true);
        api.answer(appContracts.requestEmailChange, {
            message: "Approve the change from the email sent to me@example.com.",
        });
        await requestChange("new@example.com");
        await waitFor(() =>
            expect(toast.success).toHaveBeenCalledWith("Approve the change from the email sent to me@example.com."),
        );
        expect(api.calls[0]?.body).toEqual({ newEmail: "new@example.com" });
    });

    it("shows why a request failed", async () => {
        const api = renderCard(true);
        api.answer(
            appContracts.requestEmailChange,
            new ApiProblem(400, { title: "Bad Request", detail: "That's already your email." }),
        );
        await requestChange("me@example.com");
        await waitFor(() => expect(toast.error).toHaveBeenCalledWith("That's already your email.", expect.anything()));
        expect(toast.success).not.toHaveBeenCalled();
    });
});
