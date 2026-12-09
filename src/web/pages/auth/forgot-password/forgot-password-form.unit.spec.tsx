import { cleanup, fireEvent, render as renderDom, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({ requestPasswordReset: vi.fn() }));
vi.mock("@/web/lib/auth-client", () => ({ authClient: { requestPasswordReset: mocks.requestPasswordReset } }));

import { createTestRouter } from "@/__tests__/router-test.utils";
import ForgotPasswordForm from "./forgot-password-form";

const Routing = createTestRouter().wrapper;
const render = (ui: React.ReactElement) => renderDom(ui, { wrapper: Routing });

const submit = (email = "me@example.com") => {
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: email } });
    fireEvent.click(screen.getByRole("button", { name: "Send reset link" }));
};

describe("ForgotPasswordForm", () => {
    beforeEach(() => vi.clearAllMocks());
    afterEach(cleanup);

    it("asks for a link and answers without saying whether the account exists", async () => {
        mocks.requestPasswordReset.mockResolvedValue({ data: { status: true }, error: null });
        render(<ForgotPasswordForm />);
        submit();
        expect(await screen.findByRole("status")).toHaveProperty(
            "textContent",
            "If an account uses this email, a reset link is on its way. It works once, for one hour.",
        );
        expect(mocks.requestPasswordReset).toHaveBeenCalledWith({ email: "me@example.com" });
        expect(screen.getByRole("link", { name: "Return to sign in" }).getAttribute("href")).toBe("/auth");
    });

    it("does not send anything without an email", async () => {
        render(<ForgotPasswordForm />);
        submit("");
        await waitFor(() => expect(screen.getByLabelText("Email").getAttribute("aria-invalid")).toBe("true"));
        expect(mocks.requestPasswordReset).not.toHaveBeenCalled();
    });

    it.each([
        [
            { data: null, error: { message: "Too many requests. Please try again later." } },
            "Too many requests. Please try again later.",
        ],
        [{ data: null, error: {} }, "Couldn't send a reset link. Try again."],
    ])("keeps the form and explains a refused request (%o)", async (response, message) => {
        mocks.requestPasswordReset.mockResolvedValue(response);
        render(<ForgotPasswordForm />);
        submit();
        expect(await screen.findByText(message)).toBeTruthy();
        expect(screen.getByRole("button", { name: "Send reset link" }).hasAttribute("disabled")).toBe(false);
    });

    it("shows a thrown non-error value", async () => {
        mocks.requestPasswordReset.mockRejectedValue("network down");
        render(<ForgotPasswordForm />);
        submit();
        expect(await screen.findByText("network down")).toBeTruthy();
    });
});
