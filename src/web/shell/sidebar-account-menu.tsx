import {
    IconApi as Api,
    IconChevronDown as ChevronDown,
    IconMoon as Moon,
    IconShield as Shield,
    IconUserShield as UserShield,
} from "@tabler/icons-react";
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
import { toggleTheme } from "@/web/lib/theme";
import { SidebarLogoutButton } from "./sidebar-logout-button";

/** The foot of the sidebar: who is signed in, their account, and the way out. */
export function SidebarAccountMenu({
    email,
    name,
    operatorMode,
}: {
    email: string;
    /** Empty only for an account made outside sign-up, which then shows its email. */
    name: string;
    operatorMode: boolean;
}) {
    const label = name.trim() || email;
    return (
        <DropdownMenu>
            <DropdownMenuTrigger className="flex h-10 w-full items-center gap-3 rounded-md px-2 text-left outline-none pointer-coarse:h-11 hover:bg-sidebar-accent focus-visible:focus-ring data-[state=open]:bg-sidebar-accent">
                <span
                    aria-hidden
                    className="grid size-6 shrink-0 place-items-center rounded-full bg-surface-active text-label-12 font-medium text-foreground"
                >
                    {label.slice(0, 1).toUpperCase() || "F"}
                </span>
                <span className="min-w-0 flex-1 truncate text-label-14 text-foreground">
                    <span className="sr-only">Account: </span>
                    {label}
                </span>
                <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            </DropdownMenuTrigger>
            <DropdownMenuContent side="top" align="start" sideOffset={8} className="w-60">
                <DropdownMenuLabel className="flex flex-col gap-1 font-normal">
                    <span className="truncate text-label-13 text-foreground">{label}</span>
                    {label !== email && <span className="truncate text-label-12 text-muted-foreground">{email}</span>}
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                <DropdownMenuItem asChild>
                    <Link href="/settings/account">
                        <UserShield />
                        <span>Account and security</span>
                    </Link>
                </DropdownMenuItem>
                <DropdownMenuItem asChild>
                    <Link href="/settings/api-keys">
                        <Api />
                        <span>API keys</span>
                    </Link>
                </DropdownMenuItem>
                {/* The sidebar links to the Platform console; inside it, this is the way back. */}
                {operatorMode && (
                    <DropdownMenuItem asChild>
                        <Link href="/">
                            <Shield />
                            <span>Leave Platform console</span>
                        </Link>
                    </DropdownMenuItem>
                )}
                <DropdownMenuItem onSelect={toggleTheme}>
                    <Moon />
                    <span>Switch theme</span>
                    <Kbd className="ml-auto">⇧T</Kbd>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <SidebarLogoutButton />
            </DropdownMenuContent>
        </DropdownMenu>
    );
}
