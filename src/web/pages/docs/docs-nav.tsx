import { useLocation } from "@tanstack/react-router";
import { Link } from "@/web/components/ui/link";
import { cn } from "@/web/lib/utils/utils";
import { DOCS_GROUPS, DOCS_PAGES, docsPath } from "./docs-pages";

function NavLinks({ current }: { current: string }) {
    return (
        <div className="space-y-6">
            {DOCS_GROUPS.map((group) => (
                <div key={group} className="space-y-1">
                    <p className="px-2 text-label-12 text-tertiary">{group}</p>
                    {DOCS_PAGES.filter((page) => page.group === group).map((page) => (
                        <Link
                            key={page.slug}
                            href={docsPath(page.slug)}
                            aria-current={docsPath(page.slug) === current ? "page" : undefined}
                            className={cn(
                                "block rounded-sm px-2 py-1 text-label-14 text-muted-foreground transition-colors duration-fast hover:bg-surface-hover hover:text-foreground",
                                "aria-[current=page]:bg-surface-active aria-[current=page]:text-foreground",
                            )}
                        >
                            {page.title}
                        </Link>
                    ))}
                </div>
            ))}
        </div>
    );
}

/** The docs index: a sticky column on wide screens, a menu above the page on narrow ones. */
export function DocsNav() {
    const pathname = useLocation({ select: (location) => location.pathname });
    const current = DOCS_PAGES.find((page) => docsPath(page.slug) === pathname);
    return (
        <nav aria-label="Documentation">
            <details className="mb-6 rounded-lg border bg-card lg:hidden">
                <summary className="cursor-pointer px-3 py-2 text-label-14">
                    {current?.title ?? "Documentation"}
                </summary>
                <div className="border-t p-2">
                    <NavLinks current={pathname} />
                </div>
            </details>
            <div className="sticky top-20 hidden lg:block">
                <NavLinks current={pathname} />
            </div>
        </nav>
    );
}
