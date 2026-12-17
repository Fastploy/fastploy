import { IconChevronDown } from "@tabler/icons-react";
import { useEffect, useState } from "react";
import { Link } from "@/web/components/ui/link";
import type { DocsHeading } from "./docs-markdown";
import { DOCS_GROUPS, DOCS_PAGES, type DocsPage, docsPath } from "./docs-pages";

/** A heading counts as the one being read once its top passes this far below the window's top, past the top bar. */
const READING_LINE = 200;

/** The heading being read: the last one whose top has passed the reading line, followed as the page scrolls. */
export function useReadingHeading(headings: DocsHeading[]) {
    const [reading, setReading] = useState(headings[0]?.id);
    useEffect(() => {
        const elements = headings.flatMap(({ id }) => document.getElementById(id) ?? []);
        if (elements.length === 0) return;
        const update = () => {
            const passed = elements.filter((element) => element.getBoundingClientRect().top < READING_LINE);
            setReading((passed.at(-1) ?? elements[0]).id);
        };
        update();
        window.addEventListener("scroll", update, { passive: true });
        return () => window.removeEventListener("scroll", update);
    }, [headings]);
    return reading;
}

/** Every group and its pages, with "On this page" under the current one: the design's docs nav. */
export function DocsToc({
    current,
    headings,
    reading,
}: {
    current: DocsPage;
    headings: DocsHeading[];
    reading?: string;
}) {
    return (
        <nav className="dc-toc" aria-label="Documentation">
            {DOCS_GROUPS.map((group) => (
                <div key={group} className="dc-toc-group">
                    <div className="nav-label">{group}</div>
                    {DOCS_PAGES.filter((page) => page.group === group).map((page) => (
                        <TocPage key={page.slug} page={page} current={page === current}>
                            {page === current && headings.length > 1 && (
                                <div className="dc-toc-sub">
                                    {headings.map((heading) => (
                                        <a
                                            key={heading.id}
                                            href={`#${heading.id}`}
                                            className={heading.id === reading ? "on" : undefined}
                                        >
                                            {heading.text}
                                        </a>
                                    ))}
                                </div>
                            )}
                        </TocPage>
                    ))}
                </div>
            ))}
        </nav>
    );
}

function TocPage({ page, current, children }: { page: DocsPage; current: boolean; children?: React.ReactNode }) {
    return (
        <>
            <Link href={docsPath(page.slug)} aria-current={current ? "page" : undefined}>
                {page.title}
            </Link>
            {children}
        </>
    );
}

/**
 * Narrower than the two columns, the nav folds into a menu above the page, named for the page; it lists the pages
 * only, and comes back closed on the page chosen.
 */
export function DocsMenu({ current }: { current: DocsPage }) {
    return (
        <details key={current.slug} className="dc-menu">
            <summary>
                {current.title}
                <IconChevronDown aria-hidden />
            </summary>
            <DocsToc current={current} headings={[]} />
        </details>
    );
}
