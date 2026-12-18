import {
    IconArrowLeft as ArrowLeft,
    IconBoltFilled as Bolt,
    IconSitemapFilled as Buildings,
    IconLayoutSidebarLeftCollapseFilled as Collapse,
    IconLayoutSidebarLeftExpandFilled as Expand,
    IconHistory as History,
    IconIdBadgeFilled as IdBadge,
    IconPackageFilled as Packages,
    IconSearchFilled as Search,
    IconAdjustmentsHorizontalFilled as Tools,
} from "@tabler/icons-react";
import { useLocation } from "@tanstack/react-router";
import { Fragment, type ReactNode } from "react";
import { isPlatformRole } from "@/shared/utils/platform-role.utils";
import CommandPalette from "@/web/components/custom/command-palette";
import { FastployGlyph, ProductIcon } from "@/web/components/custom/product-icons";
import { Kbd } from "@/web/components/ui/kbd";
import { Link } from "@/web/components/ui/link";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useUnreadAlertCount } from "@/web/lib/hooks/use-alerts";
import { useInProject } from "@/web/lib/hooks/use-project-route";
import { type Me, usePermissions } from "@/web/lib/permissions/use-permissions";
import { useCommandPalette } from "@/web/lib/states/zustand.states";
import { useAppFrame } from "./app-frame";
import { RailTip } from "./rail-tip";
import { SidebarAccountMenu } from "./sidebar-account-menu";
import { UnreadAlertsBadge } from "./sidebar-alerts-badge";
import { SidebarOrganization } from "./sidebar-organization";

interface NavItem {
    href: string;
    label: string;
    icon: ReactNode;
    active: boolean;
    /** The palette's letter after G, shown beside the label in the rail's tooltip. */
    shortcut?: string;
    /** Open Alerts not yet read, which the badge shows. */
    unread?: number;
}

interface NavSection {
    /** Shown above the section, as Infrastructure is. */
    title?: string;
    items: NavItem[];
}

const startsWith = (path: string, href: string) => path === href || path.startsWith(`${href}/`);

/**
 * The Organization's destinations, as the design lays them out: the pages of the work first, then Infrastructure.
 * Settings and Docs sit at the foot. Each shows only to the people who may open it.
 */
function workspaceSections(path: string, inProject: boolean, me: Me, unreadAlerts: number): NavSection[] {
    const isAdmin = me.can.manageOrganization;
    const item = (href: string, label: string, icon: ReactNode, shortcut?: string): NavItem => ({
        href,
        label,
        icon,
        shortcut,
        active: startsWith(path, href),
    });
    const infrastructure = [
        isAdmin && item("/compute", "Compute", <ProductIcon.compute />, "C"),
        isAdmin && item("/domains", "Domains", <ProductIcon.domain />, "N"),
        me.can.accessBackups && item("/backups", "Backups", <ProductIcon.backup />, "B"),
    ].filter((entry) => entry !== false);
    return [
        {
            items: [
                { ...item("/", "Overview", <ProductIcon.overview />, "O"), active: path === "/" },
                {
                    ...item("/projects", "Projects", <ProductIcon.projects />, "P"),
                    active: path === "/projects" || inProject,
                },
                item("/deployments", "Deployments", <ProductIcon.deployment />, "D"),
                item("/monitoring", "Monitoring", <ProductIcon.monitoring />, "M"),
                { ...item("/alerts", "Alerts", <ProductIcon.alert />, "A"), unread: unreadAlerts },
            ],
        },
        ...(infrastructure.length > 0 ? [{ title: "Infrastructure", items: infrastructure }] : []),
    ];
}

/** The Platform console's sections, in the same sidebar: tenants, then activity, then the system and its team. */
function operatorSections(path: string): NavSection[] {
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
                item("/operator/users", "Users", <ProductIcon.team />),
                item("/operator/computes", "Compute", <ProductIcon.compute />),
                item("/operator/operations", "Operations", <Bolt />),
                item("/operator/audit", "Audit log", <History />),
            ],
        },
        {
            title: "Platform",
            items: [
                item("/operator/health", "Platform health", <ProductIcon.healthCheck />),
                item("/operator/maintenance", "Maintenance", <Tools />),
                item("/operator/dependencies", "Dependencies", <Packages />),
                item("/operator/team", "Platform team", <IdBadge />),
                item("/operator/settings", "Platform settings", <ProductIcon.settings />),
            ],
        },
    ];
}

/** A titled section is a named group; the untitled first one is a plain list of rows. */
function groupOf(title: string | undefined) {
    return title ? { role: "group", "aria-label": title } : {};
}

function NavRow({ item }: { item: NavItem }) {
    const unread = item.unread ?? 0;
    return (
        <RailTip label={item.label} keys={item.shortcut ? ["G", item.shortcut] : undefined}>
            {/* Exact: the router would also mark a row above the current page, as the console's Overview. */}
            <Link
                href={item.href}
                activeOptions={{ exact: true }}
                aria-current={item.active ? "page" : undefined}
                className="nav-item focus-visible:focus-ring"
            >
                {item.icon}
                <span className="label">{item.label}</span>
                {item.unread !== undefined && <UnreadAlertsBadge count={unread} />}
            </Link>
        </RailTip>
    );
}

/** The top of the sidebar: the Organization switcher, or the console's name, and the button that folds it. */
function SidebarHead({ me, operatorMode }: { me: Me; operatorMode: boolean }) {
    const { rail, toggleSidebar } = useAppFrame();
    const fixedName = operatorMode ? "Platform console" : me.organization ? undefined : "Fastploy";
    const toggleLabel = rail ? "Expand sidebar" : "Collapse sidebar";
    return (
        <div className="sb-head">
            {fixedName ? (
                <RailTip label={fixedName}>
                    <Link href={operatorMode ? "/operator" : "/"} className="org-switch focus-visible:focus-ring">
                        <span className="brand-mark">
                            <FastployGlyph aria-hidden />
                        </span>
                        <span className="name">{fixedName}</span>
                    </Link>
                </RailTip>
            ) : (
                me.organization && (
                    <SidebarOrganization
                        organizations={me.organizations}
                        activeId={me.organization.id}
                        canManage={me.can.manageOrganization}
                        canInvite={me.can.manageTeam}
                    />
                )
            )}
            <Tooltip>
                <TooltipTrigger asChild>
                    <button
                        type="button"
                        aria-label={toggleLabel}
                        className="icon-btn sm sb-collapse focus-visible:focus-ring"
                        onClick={toggleSidebar}
                    >
                        {rail ? <Expand /> : <Collapse />}
                    </button>
                </TooltipTrigger>
                <TooltipContent side={rail ? "right" : "bottom"}>
                    {toggleLabel}
                    <Kbd>[</Kbd>
                </TooltipContent>
            </Tooltip>
        </div>
    );
}

/**
 * The design's sidebar: the Organization switcher and search on top, the destinations, then Settings, Docs and the
 * account at its foot. Inside the Platform console it shows the console's sections, with the way back.
 */
export function Sidebar() {
    const { me } = usePermissions();
    const path = useLocation({ select: (location) => location.pathname });
    const inProject = useInProject();
    const unreadAlerts = useUnreadAlertCount(!!me?.organization);
    const openPalette = useCommandPalette((state) => state.setOpen);
    if (!me) return null;
    const hasPlatformAccess = isPlatformRole(me.platformRole ?? "user");
    const operatorMode = hasPlatformAccess && path.startsWith("/operator");
    const sections = operatorMode
        ? operatorSections(path)
        : me.organization
          ? workspaceSections(path, inProject, me, unreadAlerts)
          : [];
    const docs: NavItem = {
        href: "/docs",
        label: "Docs",
        icon: <ProductIcon.docs />,
        active: startsWith(path, "/docs"),
    };

    return (
        <>
            <SidebarHead me={me} operatorMode={operatorMode} />
            {me.organization && !operatorMode && (
                <RailTip label="Search or jump" keys={["⌘K"]}>
                    <button
                        type="button"
                        onClick={() => openPalette(true)}
                        className="sb-search focus-visible:focus-ring"
                    >
                        <Search aria-hidden />
                        <span className="label">Search or jump</span>
                        <Kbd>⌘K</Kbd>
                    </button>
                </RailTip>
            )}
            {/* The rows scroll between the fixed head and account when the window is too short for all of them. */}
            <div className="sb-scroll">
                {/* A group's label sits before its rows, outside them, so the rail draws no line between groups. */}
                {sections.map((section) => (
                    <Fragment key={section.title ?? "main"}>
                        {section.title && (
                            <p className="nav-label" aria-hidden>
                                {section.title}
                            </p>
                        )}
                        <div {...groupOf(section.title)} className="nav">
                            {section.items.map((item) => (
                                <NavRow key={item.href} item={item} />
                            ))}
                        </div>
                    </Fragment>
                ))}
                <div className="sb-fill" />
                <div className="nav">
                    {operatorMode ? (
                        <NavRow
                            item={{ href: "/", label: "Leave Platform console", icon: <ArrowLeft />, active: false }}
                        />
                    ) : (
                        me.organization && (
                            <NavRow
                                item={{
                                    href: "/settings",
                                    label: "Settings",
                                    icon: <ProductIcon.settings />,
                                    shortcut: "S",
                                    active: startsWith(path, "/settings"),
                                }}
                            />
                        )
                    )}
                    <NavRow item={docs} />
                </div>
            </div>
            <SidebarAccountMenu
                email={me.user.email}
                name={me.user.name}
                operatorMode={operatorMode}
                hasPlatformAccess={hasPlatformAccess}
            />
            {me.organization && <CommandPalette />}
        </>
    );
}
