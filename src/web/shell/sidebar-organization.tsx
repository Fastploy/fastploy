import { IconSelector as Selector, IconSettingsFilled as Settings } from "@tabler/icons-react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { toast } from "sonner";
import { FastployGlyph, ProductIcon } from "@/web/components/custom/product-icons";
import {
    DropdownMenu,
    DropdownMenuCheckboxItem,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { Link } from "@/web/components/ui/link";
import { MenuFilterField, useMenuFilter } from "@/web/components/ui/menu-filter";
import { useSingleFlightCallback } from "@/web/lib/hooks/use-single-flight-callback";
import { RailTip } from "./rail-tip";

type OrganizationOption = { id: string; name: string };

export function SidebarOrganization({
    organizations,
    activeId,
    canManage,
    canInvite,
}: {
    organizations: OrganizationOption[];
    activeId: string;
    /** Owners and admins reach the Organization's General settings from here. */
    canManage: boolean;
    /** Those who manage the team can invite people from here. */
    canInvite: boolean;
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

    const filter = useMenuFilter(organizations.length);
    const shown = organizations.filter((organization) => filter.matches(organization.name));

    return (
        <DropdownMenu onOpenChange={filter.onOpenChange}>
            <RailTip label={name}>
                <DropdownMenuTrigger
                    aria-label={`Switch organization: ${name}`}
                    disabled={pending}
                    className="org-switch focus-visible:focus-ring"
                >
                    <span className="brand-mark">
                        <FastployGlyph aria-hidden />
                    </span>
                    <span className="name" title={name}>
                        {name}
                    </span>
                    <Selector className="sel" aria-hidden />
                </DropdownMenuTrigger>
            </RailTip>
            <DropdownMenuContent align="start" sideOffset={6} onKeyDownCapture={filter.onKeyDownCapture}>
                <MenuFilterField filter={filter} placeholder="Find an Organization" />
                <DropdownMenuLabel>Organizations</DropdownMenuLabel>
                {shown.map((organization) => (
                    <DropdownMenuCheckboxItem
                        key={organization.id}
                        checked={organization.id === activeId}
                        disabled={pending}
                        onSelect={(event) => {
                            if (organization.id === activeId) return event.preventDefault();
                            void switchOrganization(organization.id);
                        }}
                    >
                        <FastployGlyph aria-hidden />
                        <span className="min-w-0 flex-1 truncate">{organization.name}</span>
                    </DropdownMenuCheckboxItem>
                ))}
                {shown.length === 0 && <p className="menu-empty">No Organization matches</p>}
                {(canManage || canInvite) && <DropdownMenuSeparator />}
                {canManage && (
                    <DropdownMenuItem asChild>
                        <Link href="/settings/general">
                            <Settings aria-hidden="true" />
                            <span>General</span>
                        </Link>
                    </DropdownMenuItem>
                )}
                {canInvite && (
                    <DropdownMenuItem asChild>
                        <Link href="/settings/team">
                            <ProductIcon.team aria-hidden="true" />
                            <span>Invite people</span>
                        </Link>
                    </DropdownMenuItem>
                )}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}
