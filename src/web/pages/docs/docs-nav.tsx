import { IconChevronDown } from "@tabler/icons-react";
import { useEffect, useRef, useState } from "react";
import { Link } from "@/web/components/ui/link";
import type { DocsHeading } from "./docs-markdown";
import { DOCS_GROUPS, DOCS_PAGES, type DocsPage, docsPath } from "./docs-pages";

/** A heading counts as the one being read once its top passes this far below the window's top, past the top bar. */
const READING_LINE = 200;

/** Whether the page's end (its Previous and Next) is in the window: the last sections can't reach the reading line. */
function atPageEnd() {
    const end = document.querySelector(".dc-foot")?.getBoundingClientRect().bottom;
    return end !== undefined && end <= window.innerHeight + 1;
}

/**
 * The heading being read: the last one whose top has passed the reading line, followed as the page scrolls, once a
 * frame. At the page's end it is the section just opened from "On this page" if that one shows, else the last one.
 */
export function useReadingHeading(headings: DocsHeading[]) {
    const [reading, setReading] = useState(headings[0]?.id);
    useEffect(() => {
        const elements = headings.flatMap(({ id }) => document.getElementById(id) ?? []);
        if (elements.length === 0) return;
        let frame = 0;
        const update = () => {
            frame = 0;
            const passed = elements.filter((element) => element.getBoundingClientRect().top < READING_LINE);
            // A page short enough to show whole is still at its first section until someone reads on.
            if (passed.length > 0 && atPageEnd()) {
                const opened = elements.find(({ id }) => `#${id}` === window.location.hash);
                const shows = opened && opened.getBoundingClientRect().top < window.innerHeight;
                setReading((shows ? opened : (elements.at(-1) ?? elements[0])).id);
                return;
            }
            setReading((passed.at(-1) ?? elements[0]).id);
        };
        const schedule = () => {
            if (!frame) frame = requestAnimationFrame(update);
        };
        update();
        // Whichever element scrolls the page, its scroll reaches the document while capturing.
        document.addEventListener("scroll", schedule, { capture: true, passive: true });
        window.addEventListener("resize", schedule);
        window.addEventListener("hashchange", schedule);
        return () => {
            cancelAnimationFrame(frame);
            document.removeEventListener("scroll", schedule, { capture: true });
            window.removeEventListener("resize", schedule);
            window.removeEventListener("hashchange", schedule);
        };
    }, [headings]);
    return reading;
}

/** Keeps the section being read in view inside a nav that scrolls on its own, without moving the page. */
function useReadingInView(nav: React.RefObject<HTMLElement | null>, reading?: string) {
    useEffect(() => {
        const box = nav.current;
        const link = reading ? box?.querySelector<HTMLElement>(`a[href="#${CSS.escape(reading)}"]`) : null;
        if (!box || !link || box.scrollHeight <= box.clientHeight) return;
        const top = link.offsetTop - box.offsetTop;
        if (top < box.scrollTop || top + link.offsetHeight > box.scrollTop + box.clientHeight)
            box.scrollTo({ top: top - box.clientHeight / 2 });
    }, [nav, reading]);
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
    const nav = useRef<HTMLElement>(null);
    useReadingInView(nav, reading);
    return (
        <nav ref={nav} className="dc-toc" aria-label="Documentation">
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
                                            aria-current={heading.id === reading ? "location" : undefined}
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
                <span className="sr-only">Docs pages: </span>
                {current.title}
                <IconChevronDown aria-hidden />
            </summary>
            <DocsToc current={current} headings={[]} />
        </details>
    );
}
