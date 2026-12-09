import { IconLogout as LogOut } from "@tabler/icons-react";
import { DropdownMenuItem } from "@/web/components/ui/dropdown-menu";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";

export function SidebarLogoutButton() {
    const openDialog = useConfirmDialog((state) => state.openConfirmDialog);

    const signOutAsync = async () => {
        if (
            !(await openDialog({
                title: "Sign out",
                description: "Are you sure you want to sign out?",
                okButton: "Sign out",
            }))
        ) {
            return;
        }
        // The auth client loads on demand, so it stays out of the code every page loads.
        const { authClient } = await import("@/web/lib/auth-client");
        await authClient.signOut();
        window.open("/auth", "_self");
    };
    return (
        <DropdownMenuItem onClick={Actions.handler(() => signOutAsync())}>
            <LogOut />
            <span>Sign out</span>
        </DropdownMenuItem>
    );
}
