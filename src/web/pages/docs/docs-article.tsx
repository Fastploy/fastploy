import { IconMarkdown } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { Link } from "@/web/components/ui/link";
import { type DocsHeading, renderMarkdown } from "./docs-markdown";
import { DOCS_PAGES, type DocsPage, docsPath } from "./docs-pages";

function OnThisPage({ headings }: { headings: DocsHeading[] }) {
    if (headings.length < 2) return null;
    return (
        <aside className="hidden desktop:block">
            <div className="sticky top-20 space-y-2">
                <p className="text-label-12 text-tertiary">On this page</p>
                {headings.map((heading) => (
                    <a
                        key={heading.id}
                        href={`#${heading.id}`}
                        className="block text-label-13 text-muted-foreground transition-colors duration-fast hover:text-foreground"
                    >
                        {heading.text}
                    </a>
                ))}
            </div>
        </aside>
    );
}

function Pager({ page }: { page: DocsPage }) {
    const index = DOCS_PAGES.indexOf(page);
    const neighbours = [
        { page: DOCS_PAGES[index - 1], label: "Previous" },
        { page: DOCS_PAGES[index + 1], label: "Next" },
    ];
    return (
        <nav aria-label="Pages" className="mt-16 grid gap-3 border-t pt-6 md:grid-cols-2">
            {neighbours.map(({ page: neighbour, label }) =>
                neighbour ? (
                    <Link
                        key={label}
                        href={docsPath(neighbour.slug)}
                        aria-label={`${label}: ${neighbour.title}`}
                        className="rounded-lg border px-4 py-3 transition-colors duration-fast last:text-right hover:bg-surface-hover"
                    >
                        <span className="block text-label-12 text-tertiary">{label}</span>
                        <span className="text-heading-14">{neighbour.title}</span>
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

/** One page of the docs, for people, with a link to the same page as Markdown for agents. */
export function DocsArticle({ page }: { page: DocsPage }) {
    const { data: markdown } = useQuery({
        queryKey: ["docs", page.slug],
        queryFn: () => fetchDocsMarkdown(page.slug),
        staleTime: Number.POSITIVE_INFINITY,
    });
    useEffect(() => {
        document.title = page.slug === "index" ? "Fastploy docs" : `${page.title} · Fastploy docs`;
    }, [page]);
    if (markdown === undefined) return null;
    const { title, body, headings } = renderMarkdown(markdown);
    const crumbs = page.slug === "index" ? [{ name: "Docs" }] : [{ name: "Docs", url: "/docs" }, { name: page.title }];
    return (
        <div className="desktop:grid desktop:grid-cols-[minmax(0,1fr)_11rem] desktop:gap-12">
            <BreadcrumbSetter items={crumbs} />
            <article className="min-w-0 max-w-[44rem]">
                <header className="mb-8 border-b pb-6">
                    <h1 className="text-heading-32">{title}</h1>
                    <p className="mt-2 text-copy-16 text-muted-foreground">{page.description}</p>
                    <a
                        href={`/docs/${page.slug}.md`}
                        className="mt-4 inline-flex items-center gap-2 text-label-13 text-muted-foreground transition-colors duration-fast hover:text-foreground"
                    >
                        <IconMarkdown className="size-4" aria-hidden />
                        This page as Markdown, for agents
                    </a>
                </header>
                {body}
                <Pager page={page} />
            </article>
            <OnThisPage headings={headings} />
        </div>
    );
}
