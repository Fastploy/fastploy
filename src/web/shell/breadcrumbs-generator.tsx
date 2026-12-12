import {
    IconChevronDown as ChevronDown,
    IconChevronLeft as ChevronLeft,
    IconLayoutSidebarLeftExpand as Expand,
    IconMenu2 as Menu,
    IconSearch as Search,
} from "@tabler/icons-react";
import { Fragment, useEffect } from "react";
import { DeploymentActivityButton } from "@/web/components/custom/deployment-activity-panel";
import {
    Breadcrumb,
    BreadcrumbItem,
    BreadcrumbLink,
    BreadcrumbList,
    BreadcrumbSeparator,
} from "@/web/components/ui/breadcrumb";
import { Button } from "@/web/components/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { Link } from "@/web/components/ui/link";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useBreadcrumbs, useCommandPalette } from "@/web/lib/states/zustand.states";
import { cn } from "@/web/lib/utils/utils";
import { useAppFrame } from "./app-frame";

export const BREADCRUMB_SLOT_ID = "breadcrumb-slot";

/** Opens the sidebar: the drawer on a phone, or the folded sidebar on a wide screen (also ⌘B). */
function SidebarButton() {
    const { sidebarHidden, toggleSidebar } = useAppFrame();
    return (
        <>
            <Button
                variant="ghost"
                size="icon"
                aria-label="Open menu"
                className="-ml-2 shrink-0 pointer-coarse:size-11 md:hidden"
                onClick={toggleSidebar}
            >
                <Menu />
            </Button>
            {sidebarHidden && (
                <Tooltip>
                    <TooltipTrigger asChild>
                        <Button
                            variant="ghost"
                            size="icon"
                            aria-label="Show sidebar"
                            className="-ml-2 shrink-0 max-md:hidden"
                            onClick={toggleSidebar}
                        >
                            <Expand />
                        </Button>
                    </TooltipTrigger>
                    <TooltipContent side="bottom">Show sidebar ⌘B</TooltipContent>
                </Tooltip>
            )}
        </>
    );
}

/** The breadcrumb bar on top of every page: the way to the sidebar, the trail, and the page's own controls. */
export function BreadcrumbsGenerator() {
    const { breadcrumbs } = useBreadcrumbs();
    const openPalette = useCommandPalette((state) => state.setOpen);
    const page = breadcrumbs?.at(-1)?.name;
    // The trail already names every page, so the browser tab follows it instead of reading "Fastploy" everywhere.
    useEffect(() => {
        document.title = page ? `${page} · Fastploy` : "Fastploy";
    }, [page]);

    return (
        <header className="sticky top-0 z-sticky flex h-10 min-w-0 items-center gap-3 border-b bg-background/95 pr-2 pl-4 md:rounded-t-2xl backdrop-blur supports-[backdrop-filter]:bg-background/80">
            <SidebarButton />
            {breadcrumbs && breadcrumbs.length > 1 && (
                // On a phone the full trail truncates to nothing; a single back link to the parent reads.
                <Link
                    href={breadcrumbs[breadcrumbs.length - 2].url ?? "/"}
                    className="flex min-w-0 items-center gap-1 text-label-14 text-muted-foreground transition-colors duration-fast hover:text-foreground md:hidden"
                >
                    <ChevronLeft className="shrink-0" size={16} />
                    <span className="truncate" title={breadcrumbs[breadcrumbs.length - 2].name}>
                        {breadcrumbs[breadcrumbs.length - 2].name}
                    </span>
                </Link>
            )}
            {breadcrumbs && (
                <Breadcrumb className={cn("min-w-0 overflow-hidden", breadcrumbs.length > 1 && "hidden md:block")}>
                    <BreadcrumbList className="flex-nowrap overflow-hidden">
                        {breadcrumbs.map((x, index) => (
                            <Fragment key={x.url ?? x.name}>
                                {index > 0 && <BreadcrumbSeparator className="shrink-0" />}
                                <BreadcrumbItem className="min-w-0 shrink">
                                    {x.dropdownItems ? (
                                        <DropdownMenu>
                                            <DropdownMenuTrigger className="flex min-w-0 items-center gap-1 transition-colors hover:text-foreground">
                                                <span className="truncate" title={x.name}>
                                                    {x.name}
                                                </span>
                                                <ChevronDown className="shrink-0" size={14} />
                                            </DropdownMenuTrigger>
                                            <DropdownMenuContent align="start">
                                                {x.dropdownItems.map((item) => (
                                                    <DropdownMenuItem
                                                        key={item.url}
                                                        disabled={item.active}
                                                        asChild={!item.active}
                                                    >
                                                        {item.active ? (
                                                            <span>{item.name}</span>
                                                        ) : (
                                                            <Link href={item.url}>{item.name}</Link>
                                                        )}
                                                    </DropdownMenuItem>
                                                ))}
                                            </DropdownMenuContent>
                                        </DropdownMenu>
                                    ) : (
                                        <BreadcrumbLink
                                            className={cn(
                                                "block truncate",
                                                x.chip && "rounded-chip border px-2 text-label-12",
                                            )}
                                            href={x.url ?? undefined}
                                            title={x.name}
                                        >
                                            {x.name}
                                        </BreadcrumbLink>
                                    )}
                                </BreadcrumbItem>
                            </Fragment>
                        ))}
                    </BreadcrumbList>
                </Breadcrumb>
            )}
            {/* Pages put a control that belongs to the trail here, like the Project's Environment switcher. */}
            <div id={BREADCRUMB_SLOT_ID} className="flex min-w-0 items-center empty:hidden" />
            <div className="ml-auto flex shrink-0 items-center gap-1">
                <DeploymentActivityButton />
                {/* Desktop searches from the sidebar or ⌘K; a phone has neither within reach. */}
                <Button
                    variant="ghost"
                    size="icon"
                    className="md:hidden"
                    aria-label="Search"
                    onClick={() => openPalette(true)}
                >
                    <Search />
                </Button>
            </div>
        </header>
    );
}
