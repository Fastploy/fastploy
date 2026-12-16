import {
    IconArrowLeft as ArrowLeft,
    IconKeyboardFilled as Keyboard,
    IconMoonFilled as Moon,
    IconSelector as Selector,
    IconUserFilled as User,
} from "@tabler/icons-react";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Avatar } from "@/web/components/ui/avatar";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { Kbd } from "@/web/components/ui/kbd";
import { Link } from "@/web/components/ui/link";
import { useCommandPalette } from "@/web/lib/states/zustand.states";
import { toggleTheme } from "@/web/lib/theme";
import { RailTip } from "./rail-tip";
import { SidebarLogoutButton } from "./sidebar-logout-button";

/** The foot of the sidebar: who is signed in, their account, the theme, the console, and the way out. */
export function SidebarAccountMenu({
    email,
    name,
    operatorMode,
    hasPlatformAccess,
}: {
    email: string;
    /** Empty only for an account made outside sign-up, which then shows its email. */
    name: string;
    operatorMode: boolean;
    hasPlatformAccess: boolean;
}) {
    const label = name.trim() || email;
    const openPalette = useCommandPalette((state) => state.setOpen);
    return (
        <DropdownMenu>
            <RailTip label={label}>
                <DropdownMenuTrigger className="sb-user focus-visible:focus-ring">
                    <Avatar name={label} />
                    <span className="who">
                        <span className="sr-only">Account: </span>
                        <b>{label}</b>
                        {label !== email && <span>{email}</span>}
                    </span>
                    <Selector aria-hidden />
                </DropdownMenuTrigger>
            </RailTip>
            <DropdownMenuContent side="top" align="start" sideOffset={8} className="w-60">
                <DropdownMenuLabel className="truncate">{email}</DropdownMenuLabel>
                <DropdownMenuItem asChild>
                    <Link href="/settings/account">
                        <User />
                        <span>Account and security</span>
                    </Link>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={toggleTheme}>
                    <Moon />
                    <span>Switch theme</span>
                    <Kbd className="ml-auto">⇧T</Kbd>
                </DropdownMenuItem>
                {operatorMode ? (
                    <DropdownMenuItem asChild>
                        <Link href="/">
                            <ArrowLeft />
                            <span>Leave Platform console</span>
                        </Link>
                    </DropdownMenuItem>
                ) : (
                    <>
                        <DropdownMenuItem onSelect={() => openPalette(true)}>
                            <Keyboard />
                            <span>Keyboard shortcuts</span>
                            <Kbd className="ml-auto">?</Kbd>
                        </DropdownMenuItem>
                        {hasPlatformAccess && (
                            <DropdownMenuItem asChild>
                                <Link href="/operator">
                                    <ProductIcon.platformConsole />
                                    <span>Platform console</span>
                                </Link>
                            </DropdownMenuItem>
                        )}
                    </>
                )}
                <DropdownMenuSeparator />
                <SidebarLogoutButton />
            </DropdownMenuContent>
        </DropdownMenu>
    );
}
