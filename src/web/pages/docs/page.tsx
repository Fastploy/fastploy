import { useEffect } from "react";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Link } from "@/web/components/ui/link";
import { docsGroupIcon } from "./docs-icons";
import { DOCS_GROUPS, DOCS_PAGES, docsPath } from "./docs-pages";

const CRUMBS = [{ name: "Docs" }];

const groupId = (group: string) => `docs-${group.toLowerCase().replace(/\s+/g, "-")}`;

/** The docs home: what Fastploy is, where agents start, then every page under its group. */
export default function DocsHomePage() {
    useEffect(() => {
        document.title = "Fastploy docs";
    }, []);
    return (
        <div className="docs dc-home">
            <BreadcrumbSetter items={CRUMBS} />
            <div className="dc-hero">
                <h1>Docs</h1>
                <p className="dc-lede">
                    Fastploy runs your applications on your own Servers and operates everything underneath them.
                </p>
                <div className="dc-agents">
                    <span className="dc-agents-label">
                        <ProductIcon.terminal aria-hidden />
                        For AI agents and LLMs:
                    </span>
                    <span>
                        Index at <code>/llms.txt</code>
                    </span>
                    <span className="sep-dot" aria-hidden />
                    <span>
                        Append <code>.md</code> to any doc page for raw Markdown
                    </span>
                </div>
            </div>
            {DOCS_GROUPS.map((group) => {
                const Icon = docsGroupIcon(group);
                return (
                    <section key={group} className="dc-group" aria-labelledby={groupId(group)}>
                        <h2 id={groupId(group)}>
                            <span className="mark sm">
                                <Icon aria-hidden />
                            </span>
                            {group}
                        </h2>
                        <div className="dc-links">
                            {DOCS_PAGES.filter((page) => page.group === group).map((page) => (
                                <Link key={page.slug} href={docsPath(page.slug)}>
                                    <b>{page.title}</b> <span>{page.description}</span>
                                </Link>
                            ))}
                        </div>
                    </section>
                );
            })}
        </div>
    );
}
