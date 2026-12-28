import { cleanup, fireEvent, render as renderInto, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => {
    return {
        enable: vi.fn(),
        verifyTotp: vi.fn(),
        disable: vi.fn(),
        inputDialog: vi.fn(),
        toDataURL: vi.fn(),
        toast: { success: vi.fn(), error: vi.fn() },
    };
});
vi.mock("qrcode", () => ({ toDataURL: mocks.toDataURL }));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/web/lib/auth-client", () => ({
    authClient: { twoFactor: { enable: mocks.enable, verifyTotp: mocks.verifyTotp, disable: mocks.disable } },
}));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useInputDialog: (selector: (state: { openInputDialog: typeof mocks.inputDialog }) => unknown) =>
        selector({ openInputDialog: mocks.inputDialog }),
}));

import type { ReactElement } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { keys } from "@/shared/api/keys";
import { appContracts } from "@/shared/contracts/app";
import ToTpSettings from "./totp-settings";

/** Each render's API, whose `/me` two-factor sign-in reads again after a change. */
let api = createTestApi();
const meReadAgain = () =>
    vi
        .mocked(api.queryClient.invalidateQueries)
        .mock.calls.filter(
            ([filters]) => JSON.stringify(filters?.queryKey) === JSON.stringify(keys.prefix(appContracts.getMe)),
        );
function render(element: ReactElement) {
    api = createTestApi();
    vi.spyOn(api.queryClient, "invalidateQueries");
    return renderInto(<api.wrapper>{element}</api.wrapper>);
}

const enrollment = { method: "totp", totpURI: "otpauth://totp/Fastploy", backupCodes: ["aaaa-1111", "bbbb-2222"] };

const startEnrollment = async () => {
    fireEvent.click(screen.getByRole("button", { name: "Set up" }));
    fireEvent.change(await screen.findByLabelText("Current password"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
};

describe("Two-factor settings", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.toDataURL.mockResolvedValue("data:image/png;base64,qr");
    });
    afterEach(cleanup);

    it("enrolls an authenticator: QR code, backup codes, then a verified code", async () => {
        mocks.enable.mockResolvedValue({ data: enrollment, error: null });
        mocks.verifyTotp
            .mockResolvedValueOnce({ error: { message: "Invalid code" } })
            .mockResolvedValueOnce({ error: null });
        render(<ToTpSettings totpEnabled={false} />);
        expect(screen.getByText("Off")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Turn off" })).toBeNull();
        await startEnrollment();

        expect((await screen.findByRole("img", { name: "Authenticator QR code" })).getAttribute("src")).toBe(
            "data:image/png;base64,qr",
        );
        expect(mocks.enable).toHaveBeenCalledWith({ password: "secret", issuer: "Fastploy", method: "totp" });
        expect(mocks.toDataURL).toHaveBeenCalledWith("otpauth://totp/Fastploy");
        expect(screen.getByText("aaaa-1111")).toBeTruthy();
        expect(screen.queryByLabelText("Current password")).toBeNull();

        const code = screen.getByLabelText("Code");
        fireEvent.change(code, { target: { value: "12345" } });
        fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
        expect(await screen.findByText("Enter the 6-digit code.")).toBeTruthy();
        expect(mocks.verifyTotp).not.toHaveBeenCalled();

        fireEvent.change(code, { target: { value: "123456" } });
        fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
        await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith("Invalid code"));
        fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
        await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith("Two-factor authentication is on"));
        expect(mocks.verifyTotp).toHaveBeenLastCalledWith({ code: "123456", trustDevice: false });
        expect(meReadAgain()).toHaveLength(1);
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it.each([
        [{ data: null, error: { message: "Wrong password" } }, "Wrong password"],
        [{ data: null, error: {} }, "Couldn't start setup. Try again."],
        [{ data: { method: "otp" }, error: null }, "Couldn't start setup. Try again."],
    ])("reports a failed enrollment start (%o)", async (response, message) => {
        mocks.enable.mockResolvedValue(response);
        render(<ToTpSettings totpEnabled={false} />);
        await startEnrollment();
        await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith(message));
        expect(screen.getByLabelText("Current password")).toBeTruthy();
    });

    it("uses fallback messages for non-error failures and resets when cancelled", async () => {
        mocks.enable.mockRejectedValueOnce("boom").mockResolvedValue({ data: enrollment, error: null });
        mocks.verifyTotp.mockResolvedValueOnce({ error: {} }).mockRejectedValueOnce("boom");
        render(<ToTpSettings totpEnabled={false} />);
        await startEnrollment();
        await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith("Couldn't start setup. Try again."));
        fireEvent.click(screen.getByRole("button", { name: "Continue" }));
        const code = await screen.findByLabelText("Code");
        fireEvent.change(code, { target: { value: "123456" } });
        fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
        await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith("That code didn't work. Try the next one."));
        fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
        await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledTimes(3));
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        fireEvent.click(screen.getByRole("button", { name: "Set up" }));
        expect(await screen.findByLabelText("Current password")).toBeTruthy();
        fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("replaces the authenticator: checks the password, turns two-factor off, and says so until the new code", async () => {
        mocks.disable
            .mockResolvedValueOnce({ error: { message: "Invalid password" } })
            .mockResolvedValueOnce({ error: null });
        mocks.enable.mockResolvedValue({ data: enrollment, error: null });
        mocks.verifyTotp.mockResolvedValue({ error: null });
        const { rerender } = render(<ToTpSettings totpEnabled />);
        fireEvent.click(screen.getByRole("button", { name: "Replace authenticator" }));
        expect(await screen.findByText(/This turns two-factor authentication off until you enter a code/)).toBeTruthy();
        fireEvent.change(screen.getByLabelText("Current password"), { target: { value: "secret" } });
        fireEvent.click(screen.getByRole("button", { name: "Continue" }));
        await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith("Invalid password"));
        expect(mocks.enable).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole("button", { name: "Continue" }));
        expect(await screen.findByText(/Two-factor authentication is off until you finish/)).toBeTruthy();
        expect(mocks.disable).toHaveBeenLastCalledWith({ password: "secret" });
        expect(mocks.disable.mock.invocationCallOrder[1]).toBeLessThan(mocks.enable.mock.invocationCallOrder[0] ?? 0);
        expect(meReadAgain().length).toBeGreaterThan(0);

        // The settings behind the dialog read Off as soon as `/me` answers; the dialog keeps its words.
        rerender(
            <api.wrapper>
                <ToTpSettings totpEnabled={false} />
            </api.wrapper>,
        );
        expect(screen.getByText("Off")).toBeTruthy();
        expect(screen.getByRole("heading", { name: "Replace authenticator" })).toBeTruthy();
        fireEvent.change(screen.getByLabelText("Code"), { target: { value: "123456" } });
        fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
        await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith("Authenticator replaced"));
        expect(mocks.disable).toHaveBeenCalledTimes(2);
    });

    it("turns two-factor authentication off after the password is confirmed", async () => {
        mocks.inputDialog
            .mockResolvedValueOnce(undefined)
            .mockResolvedValueOnce("wrong")
            .mockResolvedValueOnce("wrong")
            .mockResolvedValueOnce("secret");
        mocks.disable
            .mockResolvedValueOnce({ error: { message: "Invalid password" } })
            .mockResolvedValueOnce({ error: {} })
            .mockResolvedValueOnce({ error: null });
        render(<ToTpSettings totpEnabled />);
        expect(screen.getByText("On")).toBeTruthy();
        expect(screen.getByRole("button", { name: "Replace authenticator" })).toBeTruthy();
        const turnOff = screen.getByRole("button", { name: "Turn off" });
        fireEvent.click(turnOff);
        await waitFor(() => expect(mocks.inputDialog).toHaveBeenCalledTimes(1));
        expect(mocks.disable).not.toHaveBeenCalled();
        fireEvent.click(turnOff);
        await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith("Invalid password"));
        fireEvent.click(turnOff);
        await waitFor(() =>
            expect(mocks.toast.error).toHaveBeenCalledWith("Couldn't turn it off. Check your password and try again."),
        );
        fireEvent.click(turnOff);
        await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith("Two-factor authentication turned off"));
        expect(mocks.disable).toHaveBeenLastCalledWith({ password: "secret" });
        expect(meReadAgain()).toHaveLength(1);
    });
});
