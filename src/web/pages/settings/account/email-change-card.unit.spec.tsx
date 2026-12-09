import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import EmailChangeCard from "./email-change-card";

function renderCard(emailAvailable: boolean, api = createTestApi()) {
    render(
        <api.wrapper>
            <EmailChangeCard email="me@example.com" emailAvailable={emailAvailable} />
        </api.wrapper>,
    );
    return api;
}

function requestChange(newEmail: string) {
    fireEvent.change(screen.getByLabelText("New email"), { target: { value: newEmail } });
    fireEvent.click(screen.getByRole("button", { name: "Change email" }));
}

describe("Email change card", () => {
    afterEach(cleanup);

    it("explains that a change needs email delivery and offers no form without it", () => {
        renderCard(false);
        expect(screen.getByText(/You sign in with me@example.com/).textContent).toContain(
            "Email changes aren't available yet.",
        );
        expect(screen.queryByLabelText("New email")).toBeNull();
    });

    it("asks for the new address and shows where to approve it", async () => {
        const api = renderCard(true);
        api.answer(appContracts.requestEmailChange, {
            message: "Approve the change from the email sent to me@example.com.",
        });
        requestChange("new@example.com");
        expect((await screen.findByRole("status")).textContent).toContain("Approve the change");
        expect(api.calls[0]?.body).toEqual({ newEmail: "new@example.com" });
    });

    it("shows why a request failed", async () => {
        const api = renderCard(true);
        api.answer(
            appContracts.requestEmailChange,
            new ApiProblem(400, { title: "Bad Request", detail: "That's already your email." }),
        );
        requestChange("me@example.com");
        await waitFor(() => expect(screen.getByText("That's already your email.")).toBeTruthy());
        expect(screen.queryByRole("status")).toBeNull();
    });
});
