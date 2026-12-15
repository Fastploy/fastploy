import { IconCheck as Check, IconChevronDown as ChevronDown, IconSettings as Settings } from "@tabler/icons-react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { toast } from "sonner";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { Link } from "@/web/components/ui/link";
import { useSingleFlightCallback } from "@/web/lib/hooks/use-single-flight-callback";

type OrganizationOption = { id: string; name: string };

/**
 * The switcher opens over the sidebar's rows, so it is opaque from its first frame: a fade from transparent that a
 * background or throttled tab never finishes left its rows showing through it.
 */
const OPAQUE_AT_ONCE = { animation: "none" } as const;

export function SidebarOrganization({
    organizations,
    activeId,
    canManage,
}: {
    organizations: OrganizationOption[];
    activeId: string;
    /** Owners and admins can rename the Organization from here. */
    canManage: boolean;
}) {
    const name = organizations.find(({ id }) => id === activeId)?.name ?? "Organization";
    const [pending, setPending] = useState(false);
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const switchOrganization = useSingleFlightCallback(async (organizationId: string) => {
        setPending(true);
        try {
            // The auth client loads on demand, so it stays out of the code every page loads.
            const { authClient } = await import("@/web/lib/auth-client");
            const result = await authClient.organization.setActive({ organizationId });
            if (result.error) {
                toast.error(result.error.message ?? "Could not switch organizations. Try again.");
                return;
            }
            // Everything read for the last Organization is stale.
            await queryClient.invalidateQueries();
            await navigate({ to: "/" });
        } catch {
            toast.error("Could not switch organizations. Try again.");
        } finally {
            setPending(false);
        }
    });

    return (
        <DropdownMenu>
            <DropdownMenuTrigger
                aria-label={`Switch organization: ${name}`}
                disabled={pending}
                className="flex h-10 w-full min-w-0 items-center gap-3 rounded-md px-2 text-left text-label-14 text-foreground outline-none transition-colors duration-fast pointer-coarse:h-11 hover:bg-sidebar-accent focus-visible:focus-ring data-[state=open]:bg-sidebar-accent"
            >
                <OrganizationMonogram name={name} />
                <span className="min-w-0 flex-1 truncate" title={name}>
                    {name}
                </span>
                <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-60 shadow-lg" style={OPAQUE_AT_ONCE}>
                {organizations.map((organization) => (
                    <DropdownMenuItem
                        key={organization.id}
                        disabled={pending || organization.id === activeId}
                        onSelect={() => void switchOrganization(organization.id)}
                    >
                        <OrganizationMonogram name={organization.name} />
                        <span className="min-w-0 flex-1 truncate">{organization.name}</span>
                        {organization.id === activeId && <Check aria-hidden="true" />}
                    </DropdownMenuItem>
                ))}
                {canManage && (
                    <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem asChild>
                            <Link href="/settings/general">
                                <Settings aria-hidden="true" />
                                <span>General settings</span>
                            </Link>
                        </DropdownMenuItem>
                    </>
                )}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

/**
 * An Organization's initial on a tile, so switching between them isn't a guess between identical logos. The initial
 * is drawn by CSS, not written as text: as text it joined the button's visible label ("AAcme"), which then no
 * longer matched the name the switcher is announced by.
 */
function OrganizationMonogram({ name }: { name: string }) {
    return (
        <span
            aria-hidden="true"
            data-initial={Array.from(name.trim())[0]?.toUpperCase() ?? "O"}
            className="flex size-5 shrink-0 items-center justify-center rounded-xs bg-surface-active text-label-12 font-medium text-foreground before:content-[attr(data-initial)]"
        />
    );
}
