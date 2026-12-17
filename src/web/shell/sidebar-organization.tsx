import {
    IconSearchFilled as Search,
    IconSelector as Selector,
    IconSettingsFilled as Settings,
} from "@tabler/icons-react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type KeyboardEvent, useRef, useState } from "react";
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
import { useSingleFlightCallback } from "@/web/lib/hooks/use-single-flight-callback";
import { RailTip } from "./rail-tip";

/** Past this many Organizations, the menu gets its filter. */
const FILTER_FROM = 7;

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

    const [filter, setFilter] = useState("");
    const filterInput = useRef<HTMLInputElement>(null);
    const filtering = organizations.length > FILTER_FROM;
    const query = filter.trim().toLowerCase();
    const shown = organizations.filter((organization) => organization.name.toLowerCase().includes(query));

    return (
        <DropdownMenu
            onOpenChange={(open) => {
                setFilter("");
                // The filter takes the keys first, once the menu has placed its own focus.
                if (open && filtering) window.requestAnimationFrame(() => filterInput.current?.focus());
            }}
        >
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
            <DropdownMenuContent
                align="start"
                className="w-60"
                onKeyDownCapture={filtering ? (event) => typeIntoFilter(event, filterInput.current) : undefined}
            >
                {/* The design's filter appears past seven Organizations. */}
                {filtering && (
                    <div className="menu-search">
                        <Search aria-hidden className="size-3.5" />
                        <input
                            ref={filterInput}
                            value={filter}
                            onChange={(event) => setFilter(event.target.value)}
                            onKeyDown={(event) => leaveFilter(event)}
                            placeholder="Find an Organization"
                            aria-label="Find an Organization"
                        />
                    </div>
                )}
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

/** A letter typed on a row goes to the filter, so typing keeps filtering while the pointer moves focus around. */
function typeIntoFilter(event: KeyboardEvent<HTMLDivElement>, input: HTMLInputElement | null) {
    if (!input || event.target === input || event.key.length !== 1 || event.metaKey || event.ctrlKey) return;
    input.focus();
}

/** In the filter, ↓ moves to the first result and Escape closes the menu; every other key stays with the text. */
function leaveFilter(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Escape" || event.key === "Tab") return;
    event.stopPropagation();
    if (event.key !== "ArrowDown") return;
    event.preventDefault();
    event.currentTarget.closest('[role="menu"]')?.querySelector<HTMLElement>('[role^="menuitem"]')?.focus();
}
