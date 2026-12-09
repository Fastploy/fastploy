import pages from "./docs-pages.json";

export type DocsPage = { slug: string; title: string; description: string; group: string };

/**
 * Every docs page, in reading order, from `docs-pages.json`, which the CLI build also reads for `llms.txt`.
 * Each is `public/docs/<slug>.md`, served as-is for agents at `/docs/<slug>.md` and rendered for people at
 * `/docs/<slug>`.
 */
export const DOCS_PAGES: DocsPage[] = pages;

export const DOCS_GROUPS = [...new Set(DOCS_PAGES.map(({ group }) => group))];

export function docsPath(slug: string) {
    return slug === "index" ? "/docs" : `/docs/${slug}`;
}

export function findDocsPage(slug: string) {
    return DOCS_PAGES.find((page) => page.slug === slug);
}
