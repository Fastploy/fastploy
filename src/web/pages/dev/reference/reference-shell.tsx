import {
    IconAlertTriangleFilled,
    IconArchiveFilled,
    IconBellFilled,
    IconBook2Filled,
    IconChartAreaFilled,
    IconChevronDown,
    IconChevronRight,
    IconFolderFilled,
    IconLayoutDashboardFilled,
    IconMenu2,
    IconPuzzleFilled,
    IconSearchFilled,
    IconSelector,
    IconSitemapFilled,
    IconWorldFilled,
    IconX,
} from "@tabler/icons-react";
import { type ComponentType, type ReactNode, useState } from "react";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { cn } from "@/web/lib/utils/utils";
import { ORGANIZATION } from "./reference-data";

type NavItem = { label: string; icon: ComponentType<{ className?: string }>; badge?: string };

/** One sidebar, the same for the Organization and inside a Project; no icon rail. */
const MAIN: NavItem[] = [
    { label: "Overview", icon: IconLayoutDashboardFilled },
    { label: "Projects", icon: IconFolderFilled },
    { label: "Deployments", icon: ProductIcon.deployment },
    { label: "Builds", icon: ProductIcon.build },
    { label: "Monitoring", icon: IconChartAreaFilled },
    { label: "Backups", icon: IconArchiveFilled },
    { label: "Domains", icon: IconWorldFilled },
    { label: "Compute", icon: ProductIcon.cpu },
    { label: "Activity", icon: IconChartAreaFilled },
    { label: "Alerts", icon: IconBellFilled, badge: "1" },
];

const SETTINGS: NavItem[] = [
    { label: "General", icon: IconSitemapFilled },
    { label: "Team", icon: ProductIcon.team },
    { label: "Integrations", icon: IconPuzzleFilled },
    { label: "Notifications", icon: IconAlertTriangleFilled },
];

type Crumb = { label: string; chip?: boolean };

function NavLink({ item, active }: { item: NavItem; active: boolean }) {
    const Icon = item.icon;
    return (
        <a
            href="#reference"
            aria-current={active ? "page" : undefined}
            className={cn(
                "flex h-8 items-center gap-3 rounded-md px-2 text-label-14 pointer-coarse:h-11 text-sidebar-foreground transition-colors duration-fast hover:bg-sidebar-accent hover:text-foreground focus-visible:focus-ring",
                active && "bg-sidebar-active text-foreground",
            )}
        >
            <Icon className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
            {item.badge && (
                <span className="rounded-chip bg-danger/12 px-2 font-mono text-label-12 tabular-nums text-danger">
                    {item.badge}
                    <span className="sr-only"> open Alert</span>
                </span>
            )}
        </a>
    );
}

function Sidebar({ active }: { active: string }) {
    return (
        <nav aria-label="Main" className="flex h-full flex-col gap-4 p-3">
            <button
                type="button"
                className="flex h-10 items-center gap-3 rounded-md px-2 text-left pointer-coarse:h-11 hover:bg-sidebar-accent focus-visible:focus-ring"
            >
                <img src="/brand/fastploy-mark.svg" alt="" width={20} height={20} className="shrink-0" />
                <span className="min-w-0 flex-1 truncate text-label-14 text-foreground">{ORGANIZATION.name}</span>
                <IconSelector className="size-4 text-muted-foreground" aria-hidden />
                <span className="sr-only">Switch Organization</span>
            </button>
            <button
                type="button"
                className="flex h-8 items-center gap-2 rounded-md border bg-surface-input pointer-coarse:h-11 px-2 text-copy-13 text-muted-foreground hover:text-foreground focus-visible:focus-ring"
            >
                <IconSearchFilled className="size-4" aria-hidden />
                <span className="flex-1 text-left">Search or jump</span>
                <kbd className="rounded-chip border px-1 font-mono text-label-12">⌘K</kbd>
            </button>
            <div className="space-y-1">
                {MAIN.map((item) => (
                    <NavLink key={item.label} item={item} active={item.label === active} />
                ))}
            </div>
            <div className="space-y-1">
                <p className="px-2 pb-1 text-label-12 text-tertiary">Settings</p>
                {SETTINGS.map((item) => (
                    <NavLink key={item.label} item={item} active={false} />
                ))}
            </div>
            <div className="mt-auto space-y-1">
                <NavLink item={{ label: "Docs", icon: IconBook2Filled }} active={false} />
                <button
                    type="button"
                    className="flex h-10 w-full items-center gap-3 pointer-coarse:h-11 rounded-md px-2 text-left hover:bg-sidebar-accent focus-visible:focus-ring"
                >
                    <span className="flex size-6 items-center justify-center rounded-full bg-surface-active text-label-12 text-foreground">
                        {ORGANIZATION.initials}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-label-14 text-foreground">{ORGANIZATION.owner}</span>
                    <IconChevronDown className="size-4 text-muted-foreground" aria-hidden />
                </button>
            </div>
        </nav>
    );
}

function Breadcrumbs({ crumbs }: { crumbs: Crumb[] }) {
    return (
        <ol className="flex min-w-0 items-center gap-1 text-label-14">
            {crumbs.map((crumb, index) => (
                <li key={crumb.label} className="flex min-w-0 items-center gap-1">
                    {index > 0 && <IconChevronRight className="size-4 shrink-0 text-tertiary" aria-hidden />}
                    {crumb.chip ? (
                        <span className="inline-flex h-6 items-center gap-1 rounded-chip border bg-surface-input px-2 text-label-13 text-foreground">
                            {crumb.label}
                            <IconChevronDown className="size-3 text-muted-foreground" aria-hidden />
                        </span>
                    ) : (
                        <span
                            className={cn(
                                "truncate",
                                index === crumbs.length - 1 ? "text-foreground" : "text-muted-foreground",
                            )}
                        >
                            {crumb.label}
                        </span>
                    )}
                </li>
            ))}
        </ol>
    );
}

/**
 * The shell every reference screen sits in, drawn over the current frame: the sidebar beside an inset canvas whose
 * first row is the breadcrumb bar. On a phone the sidebar is a drawer behind the menu button.
 */
export function ReferenceShell({
    active,
    crumbs,
    children,
    bleed = false,
}: {
    active: string;
    crumbs: Crumb[];
    children: ReactNode;
    /** The canvas fills the frame instead of sitting in the page column. */
    bleed?: boolean;
}) {
    const [drawer, setDrawer] = useState(false);
    return (
        // Above every layer of the frame it is drawn over, the sidebar included.
        <div id="reference" className="fixed inset-0 z-popover flex overflow-y-auto bg-sidebar">
            <aside className="sticky top-0 hidden h-svh w-62 shrink-0 md:block">
                <Sidebar active={active} />
            </aside>
            {drawer && (
                <div className="fixed inset-0 z-dialog flex md:hidden">
                    <aside className="h-full w-72 bg-sidebar shadow-lg">
                        <Sidebar active={active} />
                    </aside>
                    <button
                        type="button"
                        aria-label="Close menu"
                        className="flex-1 bg-scrim/70"
                        onClick={() => setDrawer(false)}
                    >
                        <IconX className="ml-auto mr-4 mt-4 size-5 text-foreground" aria-hidden />
                    </button>
                </div>
            )}
            <main className="flex min-h-svh min-w-0 flex-1 flex-col md:m-2 md:min-h-0 md:rounded-2xl md:shadow-hairline bg-background">
                <header className="sticky top-0 z-sticky flex h-10 shrink-0 items-center gap-2 border-b bg-background px-4 md:rounded-t-2xl">
                    <button
                        type="button"
                        aria-label="Open menu"
                        className="-ml-1 flex size-8 items-center justify-center pointer-coarse:size-11 rounded-md text-muted-foreground hover:text-foreground focus-visible:focus-ring md:hidden"
                        onClick={() => setDrawer(true)}
                    >
                        <IconMenu2 className="size-4" />
                    </button>
                    <Breadcrumbs crumbs={crumbs} />
                </header>
                {bleed ? (
                    <div className="flex min-h-0 flex-1 flex-col">{children}</div>
                ) : (
                    <div className="w-full max-w-content px-page-gutter py-8 desktop:mx-auto">{children}</div>
                )}
            </main>
        </div>
    );
}
