import pages from "./docs-pages.json";

export type DocsPage = { slug: string; title: string; description: string; group: string };

/**
 * Every docs page, in reading order, from `docs-pages.json`, which the CLI build also reads for `llms.txt`.
 * Each is `public/docs/<slug>.md`, served as-is for agents at `/docs/<slug>.md` and rendered for people at
 * `/docs/<slug>`; `/docs` itself lists them all.
 */
export const DOCS_PAGES: DocsPage[] = pages;

export const DOCS_GROUPS = [...new Set(DOCS_PAGES.map(({ group }) => group))];

/** The page for people; appending `.md` gives the same page as Markdown, as the docs home tells agents. */
export function docsPath(slug: string) {
    return `/docs/${slug}`;
}

export function findDocsPage(slug: string) {
    return DOCS_PAGES.find((page) => page.slug === slug);
}

/** The page's Markdown, as `public/docs` serves it to agents; it changes only with a release. */
async function fetchDocsMarkdown(slug: string) {
    const response = await fetch(`/docs/${slug}.md`);
    if (!response.ok) throw new Error(`The docs page ${slug} answered ${response.status}.`);
    return response.text();
}

/** One page's Markdown as a query: its route's loader starts it, so the page opens with its text. */
export function docsMarkdownQuery(slug: string) {
    return {
        queryKey: ["docs", slug],
        queryFn: () => fetchDocsMarkdown(slug),
        staleTime: Number.POSITIVE_INFINITY,
    } as const;
}
