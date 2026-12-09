import { notFound } from "@tanstack/react-router";
import { DocsArticle } from "../docs-article";
import { findDocsPage } from "../docs-pages";

export default function DocsPage({ slug }: { slug: string }) {
    const page = findDocsPage(slug);
    // The introduction lives at /docs, not /docs/index.
    if (!page || page.slug === "index") throw notFound();
    return <DocsArticle page={page} />;
}
