import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({ signOut: vi.fn(), assign: vi.fn(), error: vi.fn() }));
vi.mock("@/web/lib/auth-client", () => ({ authClient: { signOut: mocks.signOut } }));
vi.mock("sonner", () => ({ toast: { error: mocks.error } }));

import { SwitchAccountButton } from "./switch-account-button";

describe("SwitchAccountButton", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubGlobal("location", { ...window.location, assign: mocks.assign });
    });
    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

    it("signs out and opens sign-in, which leads back with the fragment", async () => {
        mocks.signOut.mockResolvedValue({ error: null });
        render(<SwitchAccountButton returnTo="/operator/accept-invitation" fragment="token=abc" />);
        fireEvent.click(screen.getByRole("button", { name: "Switch account" }));
        await waitFor(() =>
            expect(mocks.assign).toHaveBeenCalledWith("/auth?callbackURL=%2Foperator%2Faccept-invitation#token=abc"),
        );
    });

    it("leads back without a fragment when there is none", async () => {
        mocks.signOut.mockResolvedValue({ error: null });
        render(<SwitchAccountButton returnTo="/accept-invitation?id=inv-1" />);
        fireEvent.click(screen.getByRole("button", { name: "Switch account" }));
        await waitFor(() =>
            expect(mocks.assign).toHaveBeenCalledWith("/auth?callbackURL=%2Faccept-invitation%3Fid%3Dinv-1"),
        );
    });

    it("stays put and says so when signing out fails", async () => {
        mocks.signOut.mockResolvedValue({ error: { message: "offline" } });
        render(<SwitchAccountButton returnTo="/accept-invitation?id=inv-1" />);
        fireEvent.click(screen.getByRole("button", { name: "Switch account" }));
        await waitFor(() => expect(mocks.error).toHaveBeenCalledWith("Couldn't sign out. Try again."));
        expect(mocks.assign).not.toHaveBeenCalled();
        expect(screen.getByRole("button", { name: "Switch account" }).hasAttribute("disabled")).toBe(false);
    });
});
