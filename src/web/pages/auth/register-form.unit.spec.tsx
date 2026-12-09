import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({ signIn: vi.fn(), assign: vi.fn() }));
vi.mock("@/web/lib/auth-client", () => ({ authClient: { signIn: { email: mocks.signIn } } }));

import { createTestApi } from "@/__tests__/api-test-client";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import UserRegistrationForm from "./register-form";

let api: ReturnType<typeof createTestApi>;

function renderForm(props: { callbackUrl: string; invited?: boolean }) {
    render(
        <api.wrapper>
            <UserRegistrationForm {...props} />
        </api.wrapper>,
    );
}

function fillAndSubmit(password = "long-test-password", confirmation = password) {
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "New@example.com" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: password } });
    fireEvent.change(screen.getByLabelText("Confirm password"), { target: { value: confirmation } });
    fireEvent.click(screen.getByRole("button", { name: "Create account" }));
}

describe("Registration", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        api = createTestApi();
        vi.stubGlobal("location", { ...window.location, hash: "", assign: mocks.assign });
    });
    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

    it("keeps verification instructions visible and provides a route back to sign in", async () => {
        api.answer(appContracts.registerAccount, { next: "verify" });
        renderForm({ callbackUrl: "/" });
        fillAndSubmit();
        expect((await screen.findByRole("status")).textContent).toBe(
            "Account created. Verify your email, then sign in.",
        );
        expect(screen.getByRole("link", { name: "Return to sign in" }).getAttribute("href")).toBe("/auth");
        expect(screen.queryByRole("button", { name: "Create account" })).toBeNull();
        expect(api.calls[0]?.body).toMatchObject({ email: "New@example.com", callbackURL: "/" });
        expect(mocks.signIn).not.toHaveBeenCalled();
    });

    it("signs the new account in and continues to the invitation", async () => {
        api.answer(appContracts.registerAccount, { next: "signIn" });
        mocks.signIn.mockResolvedValue({ data: {}, error: null });
        renderForm({ callbackUrl: "/accept-invitation?id=inv-1" });
        fillAndSubmit();
        await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith("/accept-invitation?id=inv-1"));
        expect(mocks.signIn).toHaveBeenCalledWith({ email: "new@example.com", password: "long-test-password" });
    });

    it("leaves a new account whose sign-in failed to the sign-in form", async () => {
        api.answer(appContracts.registerAccount, { next: "signIn" });
        mocks.signIn.mockResolvedValue({ data: null, error: { message: "nope" } });
        renderForm({ callbackUrl: "/" });
        fillAndSubmit();
        expect(await screen.findByText("Account created. You can now sign in.")).toBeTruthy();
        expect(mocks.assign).not.toHaveBeenCalled();
    });

    it("asks an invited person for no Organization name", () => {
        renderForm({ callbackUrl: "/accept-invitation?id=inv-1", invited: true });
        expect(screen.queryByLabelText("Organization name (optional)")).toBeNull();
        expect(screen.getByText("You join the Organization that invited you.")).toBeTruthy();
    });

    it("asks for the password twice and rejects a mismatch before registering", async () => {
        renderForm({ callbackUrl: "/" });
        expect(screen.getByLabelText("Organization name (optional)")).toBeTruthy();
        expect(screen.getByText("Invited to an Organization? Leave this empty to join only theirs.")).toBeTruthy();
        fillAndSubmit("long-test-password", "long-test-passwrd");
        await waitFor(() => expect(screen.getByText("Passwords do not match.")).toBeTruthy());
        expect(api.calls).toEqual([]);
    });

    it("shows a refused registration, and field errors on their fields", async () => {
        api.answer(
            appContracts.registerAccount,
            new ApiProblem(400, { detail: "An account with this email already exists. Sign in instead." }),
        );
        renderForm({ callbackUrl: "/" });
        fillAndSubmit();
        expect(await screen.findByText("An account with this email already exists. Sign in instead.")).toBeTruthy();

        api.answer(
            appContracts.registerAccount,
            new ApiProblem(422, { detail: "Check the highlighted fields.", errors: { email: ["Email is taken"] } }),
        );
        fireEvent.click(screen.getByRole("button", { name: "Create account" }));
        expect(await screen.findByText("Email is taken")).toBeTruthy();
    });

    it("says so after too many sign-ups from one address", async () => {
        api.answer(appContracts.registerAccount, new ApiProblem(429, { code: "rate_limited" }));
        renderForm({ callbackUrl: "/" });
        fillAndSubmit();
        expect(await screen.findByText("Too many attempts. Try again in a minute.")).toBeTruthy();
    });
});
