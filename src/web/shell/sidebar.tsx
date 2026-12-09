import {
    IconActivity as Activity,
    IconBell as Bell,
    IconBook2 as Book,
    IconBuilding as Buildings,
    IconFileTime as FileClock,
    IconPackages as Packages,
    IconPlug as Plug,
    IconSearch as Search,
    IconShield as Shield,
    IconTools as Tools,
    IconUsers as Users,
    IconUsersGroup as UsersGroup,
} from "@tabler/icons-react";
import { useLocation } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { appContracts } from "@/shared/contracts/app";
import { isPlatformRole } from "@/shared/utils/platform-role.utils";
import CommandPalette from "@/web/components/custom/command-palette";
import FastployLogo from "@/web/components/custom/fastploy-logo";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Kbd } from "@/web/components/ui/kbd";
import { Link } from "@/web/components/ui/link";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useProjectRoute } from "@/web/lib/hooks/use-project-route";
import { type Me, usePermissions } from "@/web/lib/permissions/use-permissions";
import { useCommandPalette } from "@/web/lib/states/zustand.states";
import { cn } from "@/web/lib/utils/utils";
import { SidebarAccountMenu } from "./sidebar-account-menu";
import { UnreadAlertsBadge } from "./sidebar-alerts-badge";
import { SidebarOrganization } from "./sidebar-organization";

interface NavItem {
    href: string;
    label: string;
    icon: ReactNode;
    active: boolean;
    visible?: boolean;
    /** Open Alerts not yet read, which the badge shows. */
    unread?: number;
}

interface NavGroup {
    /** Shown above the group, as Settings is. */
    title?: string;
    items: NavItem[];
}

/**
 * Open Alerts the person sees and has not read, in an Organization. A live `alert` change makes it stale, so the badge
 * follows without polling.
 */
function useUnreadAlerts(enabled: boolean) {
    const { data } = useApiQuery(appContracts.getUnreadAlertCount, {}, { enabled });
    return enabled ? (data?.count ?? 0) : 0;
}

const startsWith = (path: string, href: string) => path === href || path.startsWith(`${href}/`);

/** The Organization's destinations, then its Settings group. */
function workspaceGroups(path: string, inProject: boolean, me: Me, unreadAlerts: number): NavGroup[] {
    const isAdmin = me.can.manageOrganization;
    const item = (href: string, label: string, icon: ReactNode, visible = true): NavItem => ({
        href,
        label,
        icon,
        active: startsWith(path, href),
        visible,
    });
    const groups: NavGroup[] = [
        {
            items: [
                { href: "/", label: "Overview", icon: <ProductIcon.overview />, active: path === "/" },
                {
                    ...item("/projects", "Projects", <ProductIcon.project />),
                    active: path === "/projects" || inProject,
                },
                item("/deployments", "Deployments", <ProductIcon.deployment />),
                item("/monitoring", "Monitoring", <ProductIcon.monitoring />),
                item("/backups", "Backups", <ProductIcon.backup />, me.can.accessBackups),
                item("/domains", "Domains", <ProductIcon.domain />, isAdmin),
                item("/compute", "Compute", <ProductIcon.compute />, isAdmin),
                { ...item("/alerts", "Alerts", <ProductIcon.alert />), unread: unreadAlerts },
            ],
        },
        {
            title: "Settings",
            items: [
                // A Member's Settings hold only their own account, which the account menu opens.
                item("/settings/general", "General", <Buildings />, isAdmin),
                item("/settings/team", "Team", <Users />, isAdmin),
                item("/settings/integrations", "Integrations", <Plug />, isAdmin),
                item("/settings/notifications", "Notifications", <Bell />, isAdmin),
            ],
        },
    ];
    // A group with nothing visible is left out.
    return groups
        .map((group) => ({ ...group, items: group.items.filter((entry) => entry.visible !== false) }))
        .filter((group) => group.items.length > 0);
}

/** The Platform console's sections, in the same sidebar: tenants, then activity, then the system and its team. */
function operatorGroups(path: string): NavGroup[] {
    const item = (href: string, label: string, icon: ReactNode): NavItem => ({
        href,
        label,
        icon,
        active: href === "/operator" ? path === href : startsWith(path, href),
    });
    return [
        {
            items: [
                item("/operator", "Overview", <ProductIcon.overview />),
                item("/operator/organizations", "Organizations", <Buildings />),
                item("/operator/users", "Users", <Users />),
                item("/operator/computes", "Compute", <ProductIcon.compute />),
                item("/operator/operations", "Operations", <Activity />),
                item("/operator/audit", "Audit log", <FileClock />),
            ],
        },
        {
            title: "Platform",
            items: [
                item("/operator/health", "Platform health", <ProductIcon.healthCheck />),
                item("/operator/maintenance", "Maintenance", <Tools />),
                item("/operator/dependencies", "Dependencies", <Packages />),
                item("/operator/team", "Platform team", <UsersGroup />),
                item("/operator/settings", "Platform settings", <ProductIcon.settings />),
            ],
        },
    ];
}

const rowClass =
    "flex h-8 w-full min-w-0 items-center gap-3 rounded-md px-2 text-left text-label-14 outline-none transition-colors duration-fast pointer-coarse:h-11 focus-visible:focus-ring [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground";

function rowState(active: boolean) {
    return active
        ? "bg-sidebar-active text-foreground"
        : "text-sidebar-foreground hover:bg-sidebar-accent hover:text-foreground";
}

function NavRow({ item }: { item: NavItem }) {
    return (
        <Link
            href={item.href}
            aria-current={item.active ? "page" : undefined}
            data-active={item.active}
            className={cn(rowClass, rowState(item.active))}
        >
            {item.icon}
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
            {item.unread !== undefined && <UnreadAlertsBadge count={item.unread} />}
        </Link>
    );
}

/** The top of the sidebar: the Organization switcher, or the console's name with the way back. */
function SidebarHead({ me, operatorMode }: { me: Me; operatorMode: boolean }) {
    if (operatorMode)
        return (
            <Link href="/operator" className={cn(rowClass, "h-10 text-foreground hover:bg-sidebar-accent")}>
                <FastployLogo className="size-5" />
                <span className="min-w-0 flex-1 truncate">Platform console</span>
            </Link>
        );
    if (!me.organization)
        return (
            <Link href="/" className={cn(rowClass, "h-10 text-foreground hover:bg-sidebar-accent")}>
                <FastployLogo className="size-5" />
                <span className="min-w-0 flex-1 truncate">Fastploy</span>
            </Link>
        );
    return (
        <SidebarOrganization
            organizations={me.organizations}
            activeId={me.organization.id}
            canManage={me.can.manageOrganization}
        />
    );
}

/**
 * The one sidebar: the Organization switcher and search on top, the destinations, then the Settings group; the docs,
 * the Platform console and the account at its foot. Inside the Platform console it shows the console's sections, with
 * the way back to the Organization. There is no icon rail.
 */
export function Sidebar() {
    const { me } = usePermissions();
    const path = useLocation({ select: (location) => location.pathname });
    const inProject = useProjectRoute().projectId !== undefined;
    const unreadAlerts = useUnreadAlerts(!!me?.organization);
    const openPalette = useCommandPalette((state) => state.setOpen);
    if (!me) return null;
    const hasPlatformAccess = isPlatformRole(me.platformRole ?? "user");
    const operatorMode = hasPlatformAccess && path.startsWith("/operator");
    const groups = operatorMode
        ? operatorGroups(path)
        : me.organization
          ? workspaceGroups(path, inProject, me, unreadAlerts)
          : [];

    return (
        <nav aria-label="Main" className="flex h-full flex-col gap-4 p-3">
            <SidebarHead me={me} operatorMode={operatorMode} />
            {me.organization && !operatorMode && (
                <button
                    type="button"
                    onClick={() => openPalette(true)}
                    className="flex h-8 items-center gap-2 rounded-md border bg-surface-input px-2 text-copy-13 text-muted-foreground outline-none transition-colors duration-fast pointer-coarse:h-11 hover:text-foreground focus-visible:focus-ring [&_svg]:size-4"
                >
                    <Search aria-hidden />
                    <span className="flex-1 text-left">Search or jump</span>
                    <Kbd>⌘K</Kbd>
                </button>
            )}
            <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain">
                {groups.map((group) => (
                    <div key={group.title ?? "main"} className="space-y-1">
                        {group.title && <p className="px-2 pb-1 text-label-12 text-tertiary">{group.title}</p>}
                        {group.items.map((item) => (
                            <NavRow key={item.href} item={item} />
                        ))}
                    </div>
                ))}
            </div>
            <div className="space-y-1">
                <NavRow item={{ href: "/docs", label: "Docs", icon: <Book />, active: startsWith(path, "/docs") }} />
                {hasPlatformAccess && !operatorMode && (
                    <NavRow item={{ href: "/operator", label: "Platform console", icon: <Shield />, active: false }} />
                )}
                <SidebarAccountMenu email={me.user.email} name={me.user.name} operatorMode={operatorMode} />
            </div>
            {me.organization && <CommandPalette />}
        </nav>
    );
}
