import { cleanup, fireEvent, render as renderDom, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
    signIn: vi.fn(),
    verifyTotp: vi.fn(),
    verifyBackupCode: vi.fn(),
    sendVerificationEmail: vi.fn(),
    assign: vi.fn(),
}));
vi.mock("@/web/lib/auth-client", () => ({
    authClient: {
        signIn: { email: mocks.signIn },
        twoFactor: { verifyTotp: mocks.verifyTotp, verifyBackupCode: mocks.verifyBackupCode },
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
        // A phone filling the code in puts all six digits in the first box, which spreads them over the six.
        const first = (await screen.findByLabelText("Digit 1")) as HTMLInputElement;
        expect(mocks.assign).not.toHaveBeenCalled();
        fireEvent.change(first, { target: { value: "123456" } });
        expect([1, 2, 3, 4, 5, 6].map((n) => (screen.getByLabelText(`Digit ${n}`) as HTMLInputElement).value)).toEqual([
            "1",
            "2",
            "3",
            "4",
            "5",
            "6",
        ]);
        for (const message of ["Invalid code", "That code didn't work. Try the next one.", "offline"]) {
            fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
            expect(await screen.findByText(message)).toBeTruthy();
        }
        fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
        await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith("/settings"));
        expect(mocks.verifyTotp).toHaveBeenLastCalledWith({ code: "123456", trustDevice: false });
    });

    it("asks for all six digits, moves box to box as they are typed, and back on Backspace", async () => {
        mocks.signIn.mockResolvedValue({ data: { twoFactorRedirect: true }, error: null });
        mocks.verifyTotp.mockResolvedValue({ error: null });
        render(<UserLoginForm callbackUrl="/" />);
        signIn();
        const box = (n: number) => screen.getByLabelText(`Digit ${n}`) as HTMLInputElement;
        await screen.findByLabelText("Digit 1");
        expect(document.activeElement).toBe(box(1));
        fireEvent.change(box(1), { target: { value: "4" } });
        expect(document.activeElement).toBe(box(2));
        fireEvent.change(box(2), { target: { value: "x" } });
        expect(box(2).value).toBe("");
        fireEvent.keyDown(box(2), { key: "Backspace" });
        expect(document.activeElement).toBe(box(1));
        expect(box(1).value).toBe("");
        fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
        expect(await screen.findByText("Enter all six digits.")).toBeTruthy();
        expect(mocks.verifyTotp).not.toHaveBeenCalled();
        fireEvent.paste(box(3), { clipboardData: { getData: () => "987 654" } });
        expect(box(6).value).toBe("4");
        fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
        await waitFor(() => expect(mocks.verifyTotp).toHaveBeenCalledWith({ code: "987654", trustDevice: false }));
    });

    it("takes a backup code instead, says when one is wrong or used, and goes back to the authenticator", async () => {
        mocks.signIn.mockResolvedValue({ data: { twoFactorRedirect: true }, error: null });
        mocks.verifyBackupCode
            .mockResolvedValueOnce({ error: { code: "INVALID_BACKUP_CODE", message: "Invalid backup code" } })
            .mockResolvedValueOnce({ error: { message: "Too many requests. Please try again later." } })
            .mockResolvedValueOnce({ error: {} })
            .mockResolvedValueOnce({ error: null });
        render(<UserLoginForm callbackUrl="/settings" />);
        signIn();
        fireEvent.click(await screen.findByRole("button", { name: "Use a backup code" }));
        const field = screen.getByLabelText("Backup code");
        expect(document.activeElement).toBe(field);
        expect(screen.queryByLabelText("Digit 1")).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
        expect(await screen.findByText("Enter a backup code.")).toBeTruthy();
        expect(mocks.verifyBackupCode).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole("button", { name: "Use your authenticator app" }));
        expect(screen.getByLabelText("Digit 1")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Use a backup code" }));

        fireEvent.change(screen.getByLabelText("Backup code"), { target: { value: " aB3dE-9xYz1 " } });
        for (const message of [
            "That backup code is wrong or already used. Try another one.",
            "Too many requests. Please try again later.",
            "That code didn't work. Try another one.",
        ]) {
            fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
            expect(await screen.findByText(message)).toBeTruthy();
        }
        fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
        await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith("/settings"));
        expect(mocks.verifyBackupCode).toHaveBeenLastCalledWith({ code: "aB3dE-9xYz1", trustDevice: false });
        expect(mocks.verifyTotp).not.toHaveBeenCalled();
    });

    it("goes back from the code to the password on the sign-in page", async () => {
        mocks.signIn.mockResolvedValue({ data: { twoFactorRedirect: true }, error: null });
        render(<UserLoginForm callbackUrl="/" standalone />);
        signIn();
        expect(await screen.findByRole("heading", { name: "Two-factor authentication" })).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Back" }));
        expect(screen.getByLabelText("Password")).toBeTruthy();
    });

    it("also shows a non-error failure while verifying the code", async () => {
        mocks.signIn.mockResolvedValue({ data: { twoFactorRedirect: true }, error: null });
        mocks.verifyTotp.mockRejectedValue("rate limited");
        render(<UserLoginForm callbackUrl="/" />);
        signIn();
        fireEvent.change(await screen.findByLabelText("Digit 1"), { target: { value: "654321" } });
        fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
        expect(await screen.findByText("rate limited")).toBeTruthy();
    });
});
