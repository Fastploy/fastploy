import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { authClient } from "@/web/lib/auth-client";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { SidebarAccountMenu } from "./sidebar-account-menu";

vi.mock("@/web/lib/auth-client", () => ({ authClient: { signOut: vi.fn() } }));

const wrapper = () => ({ wrapper: createTestRouter().wrapper });

it.each([false, true])(
    "keeps the account menu to identity, and the way out of the console (%s)",
    async (operatorMode) => {
        render(
            <SidebarAccountMenu email="test@example.com" name="test@example.com" operatorMode={operatorMode} />,
            wrapper(),
        );
        fireEvent.keyDown(screen.getByRole("button", { name: /test@example.com/ }), { key: "ArrowDown" });
        expect(await screen.findByRole("menuitem", { name: "Account and security" })).toBeTruthy();
        expect(screen.getByRole("menuitem", { name: "API keys" }).getAttribute("href")).toBe("/settings/api-keys");
        expect(screen.getByRole("menuitem", { name: "Sign out" })).toBeTruthy();
        // The sidebar links to the console; the menu only leads back out of it.
        expect(screen.queryByRole("menuitem", { name: "Platform console" })).toBeNull();
        expect(Boolean(screen.queryByRole("menuitem", { name: "Leave Platform console" }))).toBe(operatorMode);
    },
);

it("signs out through the auth client once the person confirms", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    useConfirmDialog.setState({ openConfirmDialog: vi.fn().mockResolvedValue(true) });
    render(<SidebarAccountMenu email="ada@example.com" name="Ada" operatorMode={false} />, wrapper());
    fireEvent.keyDown(screen.getByRole("button", { name: /Ada/ }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Sign out" }));
    await waitFor(() => expect(open).toHaveBeenCalledWith("/auth", "_self"));
    expect(authClient.signOut).toHaveBeenCalledOnce();
    open.mockRestore();
});

it("shows the person's name above their email once they set one", async () => {
    render(<SidebarAccountMenu email="ada@example.com" name="Ada Lovelace" operatorMode={false} />, wrapper());
    const trigger = screen.getByRole("button", { name: /Account: ?Ada Lovelace/ });
    expect(trigger.textContent).toBe("AAccount: Ada Lovelace");
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(await screen.findByText("ada@example.com")).toBeTruthy();
});
