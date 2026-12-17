import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import RetryNotice from "@/web/components/custom/retry-notice";
import { Link } from "@/web/components/ui/link";
import { docsPageIcon } from "./docs-icons";
import { renderMarkdown } from "./docs-markdown";
import { DocsMenu, DocsToc, useReadingHeading } from "./docs-nav";
import { DOCS_PAGES, type DocsPage, docsPath } from "./docs-pages";

function Pager({ page }: { page: DocsPage }) {
    const index = DOCS_PAGES.indexOf(page);
    const neighbours = [
        { page: DOCS_PAGES[index - 1], label: "Previous" },
        { page: DOCS_PAGES[index + 1], label: "Next" },
    ];
    return (
        <nav aria-label="Previous and next" className="dc-foot">
            {neighbours.map(({ page: neighbour, label }) =>
                neighbour ? (
                    <Link key={label} href={docsPath(neighbour.slug)} className={label === "Next" ? "next" : undefined}>
                        <small>{label}</small> <b>{neighbour.title}</b>
                    </Link>
                ) : (
                    <span key={label} />
                ),
            )}
        </nav>
    );
}

/** The page's Markdown, as `public/docs` serves it to agents; it changes only with a release. */
async function fetchDocsMarkdown(slug: string) {
    const response = await fetch(`/docs/${slug}.md`);
    if (!response.ok) throw new Error(`The docs page ${slug} answered ${response.status}.`);
    return response.text();
}

/**
 * One page of the docs: the nav of every page beside it, with this page's sections under its name, and the page's
 * group above its title.
 */
export function DocsArticle({ page }: { page: DocsPage }) {
    const {
        data: markdown,
        isError,
        refetch,
    } = useQuery({
        queryKey: ["docs", page.slug],
        queryFn: () => fetchDocsMarkdown(page.slug),
        staleTime: Number.POSITIVE_INFINITY,
    });
    useEffect(() => {
        document.title = `${page.title} · Fastploy docs`;
    }, [page]);
    const rendered = useMemo(() => (markdown === undefined ? undefined : renderMarkdown(markdown)), [markdown]);
    // A link to a section arrives before the section does: once the page is in, its section is brought into view.
    useEffect(() => {
        const id = rendered && decodeURIComponent(window.location.hash.slice(1));
        if (id) document.getElementById(id)?.scrollIntoView();
    }, [rendered]);
    const headings = useMemo(() => rendered?.headings ?? [], [rendered]);
    const reading = useReadingHeading(headings);
    const crumbs = useMemo(() => [{ name: "Docs", url: "/docs" }, { name: page.title }], [page]);
    const Icon = docsPageIcon(page);
    return (
        <div className="docs dc-article">
            <BreadcrumbSetter items={crumbs} />
            {/* The nav comes with the page's sections, so they never push the pages below them down. */}
            {rendered && <DocsToc current={page} headings={headings} reading={reading} />}
            <article className="dc-prose">
                <DocsMenu current={page} />
                <div className="dc-kicker">
                    <Icon aria-hidden />
                    {page.group}
                </div>
                {/* The nav's name for the page, so the title stands before the page's Markdown arrives. */}
                <h1>{page.title}</h1>
                {isError && !rendered && <RetryNotice message="This page didn't load." onRetry={refetch} />}
                {rendered && (
                    <>
                        <div className="dc-copy">
                            {rendered.lead && <p className="dc-lead">{rendered.lead}</p>}
                            {rendered.body}
                        </div>
                        <Pager page={page} />
                    </>
                )}
            </article>
        </div>
    );
}
