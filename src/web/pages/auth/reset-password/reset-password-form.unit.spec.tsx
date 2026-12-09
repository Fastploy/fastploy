import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({ resetPassword: vi.fn() }));
vi.mock("@/web/lib/auth-client", () => ({ authClient: { resetPassword: mocks.resetPassword } }));

import { createTestApi } from "@/__tests__/api-test-client";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import ResetPasswordForm from "./reset-password-form";

let api: ReturnType<typeof createTestApi>;

const newPassword = "a-brand-new-password";

function openLink(hash: string) {
    window.history.replaceState(null, "", `/auth/reset-password${hash}`);
    render(
        <api.wrapper>
            <ResetPasswordForm />
        </api.wrapper>,
    );
}

function submit(password = newPassword, confirmation = password) {
    fireEvent.change(screen.getByLabelText("New password"), { target: { value: password } });
    fireEvent.change(screen.getByLabelText("Confirm new password"), { target: { value: confirmation } });
    fireEvent.click(screen.getByRole("button", { name: "Change password" }));
}

const expectLink = (name: string, href: string) =>
    expect(screen.getByRole("link", { name }).getAttribute("href")).toBe(href);

describe("ResetPasswordForm", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        api = createTestApi();
        api.answer(appContracts.screenPassword, undefined);
    });
    afterEach(cleanup);

    it("takes the token from the link fragment, hides it and returns to sign in afterwards", async () => {
        mocks.resetPassword.mockResolvedValue({ data: { status: true }, error: null });
        openLink("#token=reset%2Ftoken");
        await screen.findByLabelText("New password");
        expect(window.location.hash).toBe("");
        submit(`  ${newPassword}  `);
        expect(await screen.findByRole("status")).toHaveProperty(
            "textContent",
            "Password changed and every session signed out. Sign in with your new password.",
        );
        expect(mocks.resetPassword).toHaveBeenCalledWith({ newPassword, token: "reset/token" });
        expectLink("Return to sign in", "/auth");
    });

    it("refuses a breached password before spending the one-time link", async () => {
        api.answer(
            appContracts.screenPassword,
            new ApiProblem(400, { detail: "This password appears in known data breaches." }),
        );
        openLink("#token=reset-token");
        await screen.findByLabelText("New password");
        submit();
        expect(await screen.findByText("This password appears in known data breaches.")).toBeTruthy();
        expect(api.calls.map(({ body }) => body)).toEqual([{ password: newPassword }]);
        expect(mocks.resetPassword).not.toHaveBeenCalled();
    });

    it("says so when too many new passwords were screened from one address", async () => {
        api.answer(appContracts.screenPassword, new ApiProblem(429, { code: "rate_limited" }));
        openLink("#token=reset-token");
        await screen.findByLabelText("New password");
        submit();
        expect(await screen.findByText("Too many attempts. Try again in a minute.")).toBeTruthy();
        expect(mocks.resetPassword).not.toHaveBeenCalled();
    });

    it("explains a link without a token", async () => {
        openLink("");
        expect(
            await screen.findByText("This reset link is incomplete. Open the link from the email again."),
        ).toBeTruthy();
        expectLink("Request a new link", "/auth/forgot-password");
    });

    it("treats a malformed token escape as a missing token", async () => {
        openLink("#token=%E0%A4%A");
        expect(
            await screen.findByText("This reset link is incomplete. Open the link from the email again."),
        ).toBeTruthy();
    });

    it("offers a new link when the token expired or was used", async () => {
        mocks.resetPassword.mockResolvedValue({
            data: null,
            error: { code: "INVALID_TOKEN", message: "Invalid token" },
        });
        openLink("#token=used");
        await screen.findByLabelText("New password");
        submit();
        expect(await screen.findByText("This reset link has expired or was already used.")).toBeTruthy();
        expectLink("Request a new link", "/auth/forgot-password");
    });

    it.each([
        ["short", "short", "Too small: expected string to have >=12 characters"],
        [newPassword, "a-different-password", "Passwords do not match."],
    ])("applies the registration password policy before sending (%s)", async (password, confirmation, message) => {
        openLink("#token=token");
        await screen.findByLabelText("New password");
        submit(password, confirmation);
        expect(await screen.findByText(message)).toBeTruthy();
        expect(mocks.resetPassword).not.toHaveBeenCalled();
    });

    it.each([
        [{ data: null, error: { code: "PASSWORD_TOO_LONG", message: "Password too long" } }, "Password too long"],
        [{ data: null, error: { code: "UNKNOWN" } }, "Couldn't change your password. Try again."],
    ])("keeps the form and shows other refusals (%o)", async (response, message) => {
        mocks.resetPassword.mockResolvedValue(response);
        openLink("#token=token");
        await screen.findByLabelText("New password");
        submit();
        expect(await screen.findByText(message)).toBeTruthy();
        await waitFor(() =>
            expect(screen.getByRole("button", { name: "Change password" }).hasAttribute("disabled")).toBe(false),
        );
    });

    it("shows a thrown non-error value", async () => {
        mocks.resetPassword.mockRejectedValue("network down");
        openLink("#token=token");
        await screen.findByLabelText("New password");
        submit();
        expect(await screen.findByText("network down")).toBeTruthy();
    });
});
