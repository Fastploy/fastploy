import { IconLayoutSidebarLeftExpandFilled as Expand, IconSelector as Selector } from "@tabler/icons-react";
import { Fragment, useEffect } from "react";
import { DeploymentActivityButton } from "@/web/components/custom/deployment-activity-panel";
import {
    DropdownMenu,
    DropdownMenuCheckboxItem,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { Link } from "@/web/components/ui/link";
import { type Breadcrumb, useBreadcrumbs } from "@/web/lib/states/zustand.states";
import { useAppFrame } from "./app-frame";

export const BREADCRUMB_SLOT_ID = "breadcrumb-slot";
export const TOPBAR_ACTIONS_SLOT_ID = "topbar-actions-slot";

/** A crumb with siblings to switch to, such as the Project's Environments: its name and a selector. */
function DropdownCrumb({ crumb, here }: { crumb: Breadcrumb; here: boolean }) {
    return (
        <DropdownMenu>
            <DropdownMenuTrigger className={here ? "here" : undefined} title={crumb.name}>
                <span className="truncate">{crumb.name}</span>
                <Selector aria-hidden />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
                {crumb.dropdownItems?.map((item) =>
                    item.active ? (
                        <DropdownMenuCheckboxItem key={item.url} checked onSelect={(event) => event.preventDefault()}>
                            {item.name}
                        </DropdownMenuCheckboxItem>
                    ) : (
                        <DropdownMenuItem key={item.url} asChild>
                            <Link href={item.url}>{item.name}</Link>
                        </DropdownMenuItem>
                    ),
                )}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

function Crumb({ crumb, here }: { crumb: Breadcrumb; here: boolean }) {
    if (crumb.dropdownItems) return <DropdownCrumb crumb={crumb} here={here} />;
    if (here || !crumb.url)
        return (
            <span className={here ? "here" : undefined} aria-current={here ? "page" : undefined} title={crumb.name}>
                {crumb.name}
            </span>
        );
    return (
        <Link href={crumb.url} title={crumb.name}>
            {crumb.name}
        </Link>
    );
}

/**
 * The design's top bar on every page: on a phone the menu button that opens the sidebar, the trail with slashes, the page's own
 * trail controls, and the deploy activity at the end. A phone shows only the page's own crumb.
 */
export function BreadcrumbsGenerator() {
    const { breadcrumbs } = useBreadcrumbs();
    const { toggleSidebar, drawerOpen } = useAppFrame();
    const page = breadcrumbs?.at(-1)?.name;
    // The trail already names every page, so the browser tab follows it instead of reading "Fastploy" everywhere.
    useEffect(() => {
        document.title = page ? `${page} · Fastploy` : "Fastploy";
    }, [page]);

    return (
        <header className="topbar">
            <button
                type="button"
                aria-label="Open navigation"
                aria-expanded={drawerOpen}
                className="icon-btn sm menu-toggle focus-visible:focus-ring"
                onClick={toggleSidebar}
            >
                <Expand aria-hidden />
            </button>
            <nav className="crumbs" aria-label="Breadcrumb">
                {breadcrumbs?.map((crumb, index) => (
                    <Fragment key={crumb.url ?? crumb.name}>
                        {index > 0 && (
                            <span className="slash" aria-hidden>
                                /
                            </span>
                        )}
                        <Crumb crumb={crumb} here={index === breadcrumbs.length - 1} />
                    </Fragment>
                ))}
            </nav>
            {/* Pages put a control that belongs to the trail here, like the Project's Environment switcher. */}
            <div id={BREADCRUMB_SLOT_ID} className="crumbs crumbs-slot empty:hidden" />
            <div className="topbar-end">
                <DeploymentActivityButton />
                {/* And their own actions here, like a canvas's staged changes and Deploy. */}
                <div id={TOPBAR_ACTIONS_SLOT_ID} className="topbar-actions" />
            </div>
        </header>
    );
}
