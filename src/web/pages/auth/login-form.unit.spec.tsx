import { cleanup, fireEvent, render as renderDom, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
    signIn: vi.fn(),
    verifyTotp: vi.fn(),
    sendVerificationEmail: vi.fn(),
    assign: vi.fn(),
}));
vi.mock("@/web/lib/auth-client", () => ({
    authClient: {
        signIn: { email: mocks.signIn },
        twoFactor: { verifyTotp: mocks.verifyTotp },
        sendVerificationEmail: mocks.sendVerificationEmail,
    },
}));

import { createTestRouter } from "@/__tests__/router-test.utils";
import UserLoginForm from "./login-form";

const Routing = createTestRouter().wrapper;
const render = (ui: React.ReactElement) => renderDom(ui, { wrapper: Routing });

const signIn = (email = "me@example.com", password = "secret") => {
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: email } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: password } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
};

describe("UserLoginForm", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubGlobal("location", { ...window.location, assign: mocks.assign });
    });
    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

    it("signs in and continues to the callback URL", async () => {
        mocks.signIn.mockResolvedValue({ data: { user: {} }, error: null });
        render(<UserLoginForm callbackUrl="/projects" />);
        expect(screen.getByRole("link", { name: "Forgot password?" }).getAttribute("href")).toBe(
            "/auth/forgot-password",
        );
        signIn();
        await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith("/projects"));
        expect(mocks.signIn).toHaveBeenCalledWith({ email: "me@example.com", password: "secret" });
    });

    it("carries the link's fragment on to the callback, where an invitation keeps its token", async () => {
        vi.stubGlobal("location", { ...window.location, hash: "#token=abc", assign: mocks.assign });
        mocks.signIn.mockResolvedValue({ data: { user: {} }, error: null });
        render(<UserLoginForm callbackUrl="/operator/accept-invitation" />);
        signIn();
        await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith("/operator/accept-invitation#token=abc"));
    });

    it("sends an unverified address a new link that still leads to the invitation", async () => {
        mocks.signIn.mockResolvedValue({ data: null, error: { code: "EMAIL_NOT_VERIFIED", message: "ignored" } });
        mocks.sendVerificationEmail.mockResolvedValueOnce({ data: { status: true }, error: null });
        render(<UserLoginForm callbackUrl="/accept-invitation?id=inv-1" />);
        signIn();
        expect(await screen.findByText("Verify your email first. We just sent you a new link.")).toBeTruthy();
        expect(mocks.sendVerificationEmail).toHaveBeenCalledWith({
            email: "me@example.com",
            callbackURL: "/accept-invitation?id=inv-1",
        });
        expect(mocks.assign).not.toHaveBeenCalled();

        mocks.sendVerificationEmail.mockResolvedValueOnce({ data: null, error: { status: 429 } });
        fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
        expect(
            await screen.findByText("Verify your email first. Couldn't send a new link: try again in a minute."),
        ).toBeTruthy();

        mocks.sendVerificationEmail.mockRejectedValueOnce(new Error("offline"));
        mocks.signIn.mockResolvedValue({ data: null, error: { code: "EMAIL_NOT_VERIFIED" } });
        fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
        await waitFor(() => expect(mocks.sendVerificationEmail).toHaveBeenCalledTimes(3));
        expect(
            await screen.findByText("Verify your email first. Couldn't send a new link: try again in a minute."),
        ).toBeTruthy();
    });

    it.each([
        [{ code: "INVALID", message: "Invalid email or password" }, "Invalid email or password"],
        [{ code: "INVALID" }, "Couldn't sign in. Try again."],
    ])("explains a rejected sign in (%o)", async (error, message) => {
        mocks.signIn.mockResolvedValue({ data: null, error });
        render(<UserLoginForm callbackUrl="/" />);
        signIn();
        expect(await screen.findByText(message)).toBeTruthy();
        expect(mocks.assign).not.toHaveBeenCalled();
        expect(screen.getByRole("button", { name: "Sign in" }).hasAttribute("disabled")).toBe(false);
    });

    it("shows a thrown non-error value", async () => {
        mocks.signIn.mockRejectedValue("network down");
        render(<UserLoginForm callbackUrl="/" />);
        signIn();
        expect(await screen.findByText("network down")).toBeTruthy();
    });

    it("asks for a two-factor code and verifies it before continuing", async () => {
        mocks.signIn.mockResolvedValue({ data: { twoFactorRedirect: true }, error: null });
        mocks.verifyTotp
            .mockResolvedValueOnce({ error: { message: "Invalid code" } })
            .mockResolvedValueOnce({ error: {} })
            .mockRejectedValueOnce(new Error("offline"))
            .mockResolvedValueOnce({ error: null });
        render(<UserLoginForm callbackUrl="/settings" />);
        signIn();
        const code = await screen.findByLabelText("Code");
        expect(mocks.assign).not.toHaveBeenCalled();
        fireEvent.change(code, { target: { value: "123456" } });
        for (const message of ["Invalid code", "That code didn't work. Try the next one.", "offline"]) {
            fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
            expect(await screen.findByText(message)).toBeTruthy();
        }
        fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
        await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith("/settings"));
        expect(mocks.verifyTotp).toHaveBeenLastCalledWith({ code: "123456", trustDevice: false });
    });

    it("also shows a non-error failure while verifying the code", async () => {
        mocks.signIn.mockResolvedValue({ data: { twoFactorRedirect: true }, error: null });
        mocks.verifyTotp.mockRejectedValue("rate limited");
        render(<UserLoginForm callbackUrl="/" />);
        signIn();
        fireEvent.change(await screen.findByLabelText("Code"), { target: { value: "654321" } });
        fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
        expect(await screen.findByText("rate limited")).toBeTruthy();
    });
});
