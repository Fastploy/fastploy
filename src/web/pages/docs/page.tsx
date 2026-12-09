import { DocsArticle } from "./docs-article";
import { DOCS_PAGES } from "./docs-pages";

export default function DocsIndexPage() {
    return <DocsArticle page={DOCS_PAGES[0]} />;
}
