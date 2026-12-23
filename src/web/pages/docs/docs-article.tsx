import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { Link } from "@/web/components/ui/link";
import { plainFailure } from "@/web/lib/api/problem-ui";
import { docsPageIcon } from "./docs-icons";
import { renderMarkdown } from "./docs-markdown";
import { DocsMenu, DocsToc, useReadingHeading } from "./docs-nav";
import { DOCS_PAGES, type DocsPage, docsMarkdownQuery, docsPath } from "./docs-pages";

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

/** The page's Markdown is a file, not an answer of the API, so its failure has no problem to show. */
const UNREAD = plainFailure("This page didn't load.");

/**
 * One page of the docs: the nav of every page beside it, with this page's sections under its name, and the page's
 * group above its title.
 */
export function DocsArticle({ page }: { page: DocsPage }) {
    const { data: markdown, isError, refetch } = useQuery(docsMarkdownQuery(page.slug));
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
            {/* A switch waits for the text, so its sections come with the nav; a first load adds them after. */}
            <DocsToc current={page} headings={headings} reading={reading} />
            <article className="dc-prose">
                <DocsMenu current={page} />
                <div className="dc-kicker">
                    <Icon aria-hidden />
                    {page.group}
                </div>
                {/* The nav's name for the page, so the title stands before the page's Markdown arrives. */}
                <h1>{page.title}</h1>
                {isError && !rendered && <ErrorBlock presentation={UNREAD} onRetry={refetch} />}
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
