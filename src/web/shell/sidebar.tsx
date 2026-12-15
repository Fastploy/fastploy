import {
    IconActivity as Activity,
    IconBook2 as Book,
    IconBuilding as Buildings,
    IconFileTime as FileClock,
    IconPackages as Packages,
    IconSearch as Search,
    IconShield as Shield,
    IconTools as Tools,
    IconUsers as Users,
    IconUsersGroup as UsersGroup,
} from "@tabler/icons-react";
import { useLocation } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { isPlatformRole } from "@/shared/utils/platform-role.utils";
import CommandPalette from "@/web/components/custom/command-palette";
import FastployLogo from "@/web/components/custom/fastploy-logo";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Kbd } from "@/web/components/ui/kbd";
import { Link } from "@/web/components/ui/link";
import { useUnreadAlertCount } from "@/web/lib/hooks/use-alerts";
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
    /** The pages it groups: it links to the first, and lists them under it while one is open. */
    children?: NavItem[];
}

interface NavGroup {
    /** Shown above the group, as Settings is. */
    title?: string;
    items: NavItem[];
}

/** Open Alerts the person sees and has not read, in an Organization: those the Alerts page lists as unread. */
const startsWith = (path: string, href: string) => path === href || path.startsWith(`${href}/`);

/**
 * A row that groups pages, with only the pages the person may open. It links to the first and is active while any is
 * open; with a single page it is that page's row, under the group's name. Nothing is left when none is visible.
 */
function groupRow(label: string, icon: ReactNode, children: NavItem[]): NavItem[] {
    const visible = children.filter((child) => child.visible !== false);
    const [first] = visible;
    if (!first) return [];
    const unread = visible.reduce<number | undefined>(
        (total, child) => (child.unread === undefined ? total : (total ?? 0) + child.unread),
        undefined,
    );
    const row = { href: first.href, label, icon, active: visible.some((child) => child.active), unread };
    return [visible.length > 1 ? { ...row, children: visible } : row];
}

/**
 * The Organization's destinations, seven at most: related pages share a row (Usage and Alerts under Monitoring,
 * Compute and Domains under Infrastructure), and Settings is one row whose page lists its sections.
 */
function workspaceGroups(path: string, inProject: boolean, me: Me, unreadAlerts: number): NavGroup[] {
    const isAdmin = me.can.manageOrganization;
    const item = (href: string, label: string, icon: ReactNode, visible = true): NavItem => ({
        href,
        label,
        icon,
        active: startsWith(path, href),
        visible,
    });
    const items: NavItem[] = [
        { href: "/", label: "Overview", icon: <ProductIcon.overview />, active: path === "/" },
        {
            ...item("/projects", "Projects", <ProductIcon.project />),
            active: path === "/projects" || inProject,
        },
        item("/deployments", "Deployments", <ProductIcon.deployment />),
        ...groupRow("Monitoring", <ProductIcon.monitoring />, [
            item("/monitoring", "Usage", <ProductIcon.monitoring />),
            { ...item("/alerts", "Alerts", <ProductIcon.alert />), unread: unreadAlerts },
        ]),
        item("/backups", "Backups", <ProductIcon.backup />, me.can.accessBackups),
        ...groupRow("Infrastructure", <ProductIcon.compute />, [
            item("/compute", "Compute", <ProductIcon.compute />, isAdmin),
            item("/domains", "Domains", <ProductIcon.domain />, isAdmin),
        ]),
        // Opens General for admins and Account and security for anyone else; the Settings page lists every section.
        item("/settings", "Settings", <ProductIcon.settings />),
    ];
    return [{ items: items.filter((entry) => entry.visible !== false) }];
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

function NavRow({ item, nested = false }: { item: NavItem; nested?: boolean }) {
    // An open group marks the page inside it, and shows its count there.
    const expanded = item.active && item.children !== undefined;
    return (
        <Link
            href={item.href}
            aria-current={item.active && !expanded ? "page" : undefined}
            data-active={item.active}
            className={cn(rowClass, nested && "pl-8", rowState(item.active && !expanded))}
        >
            {!nested && item.icon}
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
            {item.unread !== undefined && !expanded && <UnreadAlertsBadge count={item.unread} />}
        </Link>
    );
}

/** A row, and the pages it groups under it while one of them is open. */
function NavEntry({ item }: { item: NavItem }) {
    if (!item.children || !item.active) return <NavRow item={item} />;
    return (
        <div className="space-y-1">
            <NavRow item={item} />
            <ul aria-label={item.label} className="space-y-1">
                {item.children.map((child) => (
                    <li key={child.href}>
                        <NavRow item={child} nested />
                    </li>
                ))}
            </ul>
        </div>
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
 * The one sidebar: the Organization switcher and search on top, then the destinations, Settings last; the docs, the
 * Platform console and the account at its foot. Inside the Platform console it shows the console's sections, with
 * the way back to the Organization. There is no icon rail.
 */
export function Sidebar() {
    const { me } = usePermissions();
    const path = useLocation({ select: (location) => location.pathname });
    const inProject = useProjectRoute().projectId !== undefined;
    const unreadAlerts = useUnreadAlertCount(!!me?.organization);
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
                            <NavEntry key={item.label} item={item} />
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
