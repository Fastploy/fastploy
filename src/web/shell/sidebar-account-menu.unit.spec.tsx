import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { authClient } from "@/web/lib/auth-client";
import { useCommandPalette, useConfirmDialog } from "@/web/lib/states/zustand.states";
import { SidebarAccountMenu } from "./sidebar-account-menu";

vi.mock("@/web/lib/auth-client", () => ({ authClient: { signOut: vi.fn() } }));

const wrapper = () => {
    const routing = createTestRouter();
    return {
        wrapper: ({ children }: { children: ReactNode }) => (
            <TooltipProvider>
                <routing.wrapper>{children}</routing.wrapper>
            </TooltipProvider>
        ),
    };
};

function renderMenu(props: Partial<Parameters<typeof SidebarAccountMenu>[0]> = {}) {
    return render(
        <SidebarAccountMenu
            email="test@example.com"
            name="test@example.com"
            operatorMode={false}
            hasPlatformAccess={false}
            {...props}
        />,
        wrapper(),
    );
}

const openMenu = (name: RegExp) => fireEvent.keyDown(screen.getByRole("button", { name }), { key: "ArrowDown" });

beforeEach(() => useCommandPalette.setState({ isOpen: false }));
afterEach(cleanup);

it("keeps the account menu to identity, the theme, the shortcuts and the way out", async () => {
    renderMenu();
    openMenu(/test@example.com/);
    expect((await screen.findByRole("menuitem", { name: "Account and security" })).getAttribute("href")).toBe(
        "/settings/account",
    );
    expect(screen.getByRole("menuitem", { name: /Switch theme/ })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Sign out" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "API keys" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Platform console" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: /Keyboard shortcuts/ }));
    expect(useCommandPalette.getState().isOpen).toBe(true);
});

it("leads platform staff into the console, and back out of it once inside", async () => {
    renderMenu({ hasPlatformAccess: true });
    openMenu(/test@example.com/);
    expect((await screen.findByRole("menuitem", { name: "Platform console" })).getAttribute("href")).toBe("/operator");
    expect(screen.queryByRole("menuitem", { name: "Leave Platform console" })).toBeNull();
    cleanup();

    renderMenu({ hasPlatformAccess: true, operatorMode: true });
    openMenu(/test@example.com/);
    expect((await screen.findByRole("menuitem", { name: "Leave Platform console" })).getAttribute("href")).toBe("/");
    expect(screen.queryByRole("menuitem", { name: "Platform console" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /Keyboard shortcuts/ })).toBeNull();
});

it("signs out through the auth client once the person confirms", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    useConfirmDialog.setState({ openConfirmDialog: vi.fn().mockResolvedValue(true) });
    renderMenu({ email: "ada@example.com", name: "Ada" });
    openMenu(/Ada/);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Sign out" }));
    await waitFor(() => expect(open).toHaveBeenCalledWith("/auth", "_self"));
    expect(authClient.signOut).toHaveBeenCalledOnce();
    open.mockRestore();
});

it("shows the person's name above their email once they set one, beside a picture hidden from screen readers", () => {
    renderMenu({ email: "ada@example.com", name: "Ada Lovelace" });
    const trigger = screen.getByRole("button", { name: /^Account: ?Ada Lovelace ?ada@example.com$/ });
    expect(trigger.querySelector(".avatar")?.getAttribute("aria-hidden")).toBe("true");
    expect(trigger.querySelector("b")?.textContent).toBe("Ada Lovelace");
});

it("shows the email alone for an account without a name", () => {
    renderMenu({ email: "ada@example.com", name: " " });
    const trigger = screen.getByRole("button", { name: /^Account: ?ada@example.com$/ });
    expect(trigger.querySelector("b")?.textContent).toBe("ada@example.com");
});
