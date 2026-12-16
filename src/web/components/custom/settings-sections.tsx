import { IconSearch } from "@tabler/icons-react";
import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from "react";
import EmptyState from "@/web/components/custom/empty-state";
import { SearchInput } from "@/web/components/custom/search-input";
import { SettingsFilterProvider } from "@/web/components/custom/settings-filter";
import { hiddenSections, hiddenSettings } from "@/web/components/custom/settings-filter.utils";
import { Button } from "@/web/components/ui/button";
import { cn } from "@/web/lib/utils/utils";

export interface SettingsSectionItem {
    id: string;
    title: string;
    /** The section's mark on the rail, as an element so server pages can pass one. */
    icon: ReactNode;
    description?: ReactNode;
    /** Beside the title, such as the lock of a section fastploy.yaml sets. */
    accessory?: ReactNode;
    /** The section holds one card named like the section, so the card drops its own title. */
    mergeHeading?: boolean;
    /** Consecutive sections of one group, such as each Server, sit under this label in the index. */
    indexGroup?: string;
    content: ReactNode;
}

const sectionElementId = (id: string) => `settings-section-${id}`;

/**
 * A long settings page as one flat, filterable list: each section hangs off a vertical rail with its
 * icon, cards inside a section lose their box, and wide containers get a section index on the right.
 * The filter hides the sections and settings (`Setting`) that do not mention it; settings few change
 * (`RareSetting`) wait behind "Show all settings" until the filter names them.
 */
export function SettingsSections({
    sections,
    filterable = true,
    openSection,
    compact = false,
}: {
    sections: SettingsSectionItem[];
    /** Long pages get a filter; short ones like a tab of two sections read fine without. */
    filterable?: boolean;
    /** The section to scroll to when it shows, such as the one a link names in its fragment. */
    openSection?: string;
    /** The App panel's denser rail: smaller marks and headings, sections closer together. */
    compact?: boolean;
}) {
    const listRef = useRef<HTMLDivElement>(null);
    useOpenSection(openSection);
    const [{ query, hidden, hiddenSettings }, setQuery] = useSectionFilter(listRef);
    const [showAll, setShowAll] = useState(!filterable);
    const [rareHidden, reportHidden] = useHiddenCount();
    const visible = sections.filter(({ id }) => !hidden.has(id));
    const [active, pickSection] = useActiveSection(listRef, visible.map(({ id }) => id).join(","));

    return (
        <SettingsFilterProvider value={{ query, showAll, hidden: hiddenSettings, reportHidden }}>
            <div className="@container/settings">
                {filterable && (
                    <SettingsFilter
                        query={query}
                        onChange={setQuery}
                        more={rareHidden}
                        showAll={showAll}
                        onShowAll={setShowAll}
                    />
                )}
                <div className="grid gap-8 @3xl:grid-cols-[minmax(0,1fr)_9rem]">
                    <div className="min-w-0">
                        <div ref={listRef}>
                            {sections.map((section) => (
                                <SettingsSection
                                    key={section.id}
                                    section={section}
                                    hidden={hidden.has(section.id)}
                                    compact={compact}
                                />
                            ))}
                        </div>
                        {visible.length === 0 && (
                            <EmptyState
                                size="sm"
                                icon={IconSearch}
                                title="No settings match"
                                description={`Nothing here mentions “${query.trim()}”.`}
                            />
                        )}
                    </div>
                    {/* A short page reads without an index; a long or filterable one needs it. */}
                    {(filterable || sections.length > 2) && (
                        <SectionIndex
                            sections={visible}
                            active={active}
                            stickyOffset={filterable}
                            onPick={pickSection}
                        />
                    )}
                </div>
            </div>
        </SettingsFilterProvider>
    );
}

function SettingsFilter({
    query,
    onChange,
    more,
    showAll,
    onShowAll,
}: {
    query: string;
    onChange: (query: string) => void;
    /** How many rare settings are out of sight. */
    more: number;
    showAll: boolean;
    onShowAll: (showAll: boolean) => void;
}) {
    const inputRef = useRef<HTMLInputElement>(null);
    useSlashToFocus(inputRef);
    return (
        <div
            data-settings-filter
            className="sticky top-[var(--settings-sticky-top,0px)] z-sticky -mt-4 flex flex-wrap items-center gap-2 bg-background pb-6 pt-4"
        >
            <SearchInput
                ref={inputRef}
                containerClassName="min-w-56 flex-1"
                value={query}
                onChange={(event) => onChange(event.target.value)}
                placeholder="Filter settings…"
                aria-label="Filter settings"
            />
            {showAll ? (
                <Button type="button" variant="ghost" size="sm" className="shrink-0" onClick={() => onShowAll(false)}>
                    Show fewer settings
                </Button>
            ) : (
                more > 0 && (
                    <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="shrink-0"
                        onClick={() => onShowAll(true)}
                    >
                        Show all settings ({more} more)
                    </Button>
                )
            )}
        </div>
    );
}

/** How many settings report themselves out of sight, each until it shows again or leaves the page. */
function useHiddenCount() {
    const [ids, setIds] = useState<ReadonlySet<string>>(() => new Set());
    const report = useCallback((id: string) => {
        setIds((current) => new Set(current).add(id));
        return () =>
            setIds((current) => {
                const next = new Set(current);
                next.delete(id);
                return next;
            });
    }, []);
    return [ids.size, report] as const;
}

function SettingsSection({
    section,
    hidden,
    compact,
}: {
    section: SettingsSectionItem;
    hidden: boolean;
    compact: boolean;
}) {
    return (
        <section
            id={sectionElementId(section.id)}
            data-settings-section={section.id}
            data-section-title={section.title}
            data-merge-heading={section.mergeHeading || undefined}
            hidden={hidden}
            aria-labelledby={`${sectionElementId(section.id)}-title`}
            className={cn(
                "group/section grid scroll-mt-[calc(var(--settings-sticky-top,0px)+5.5rem)] gap-x-4",
                compact ? "grid-cols-[1.5rem_minmax(0,1fr)]" : "grid-cols-[2rem_minmax(0,1fr)]",
            )}
        >
            <div className="flex flex-col items-center" aria-hidden="true">
                <span
                    className={cn(
                        "flex shrink-0 items-center justify-center rounded-full border bg-background text-muted-foreground",
                        compact ? "size-6 [&_svg]:size-3.5" : "size-8 [&_svg]:size-4",
                    )}
                >
                    {section.icon}
                </span>
                <span className={cn("w-px flex-1 bg-border group-last/section:bg-transparent", compact && "mt-1")} />
            </div>
            <div className={cn("relative min-w-0", compact ? "space-y-3.5 pb-7" : "space-y-6 pb-12")}>
                <div
                    data-settings-heading
                    className={cn("flex flex-col justify-center gap-1", compact ? "min-h-6" : "min-h-8")}
                >
                    <h2
                        id={`${sectionElementId(section.id)}-title`}
                        className={cn("flex items-center gap-2", compact ? "text-heading-14" : "text-heading-16")}
                    >
                        {section.title}
                        {section.accessory}
                    </h2>
                    {section.description && <p className="text-copy-13 text-muted-foreground">{section.description}</p>}
                </div>
                {section.content}
            </div>
        </section>
    );
}

function SectionIndex({
    sections,
    active,
    stickyOffset,
    onPick,
}: {
    sections: SettingsSectionItem[];
    active?: string;
    onPick: (id: string) => void;
    /** Whether the sticky filter sits above the index. */
    stickyOffset: boolean;
}) {
    const listRef = useRef<HTMLUListElement>(null);
    useActiveInView(listRef, active);
    return (
        <nav aria-label="Settings sections" className="hidden @3xl:block">
            {/* A long index, such as one entry per Server, scrolls on its own and never leaves the screen. */}
            <ul
                ref={listRef}
                className={cn(
                    "sticky space-y-1 overflow-y-auto overscroll-contain",
                    stickyOffset
                        ? "top-[calc(var(--settings-sticky-top,0px)+5.5rem)] max-h-[calc(100dvh-var(--settings-sticky-top,0px)-6.5rem)]"
                        : "top-[calc(var(--settings-sticky-top,0px)+1rem)] max-h-[calc(100dvh-var(--settings-sticky-top,0px)-2rem)]",
                )}
            >
                {sections.map(({ id, title, indexGroup }, index) => (
                    <li key={id}>
                        {indexGroup && indexGroup !== sections[index - 1]?.indexGroup && (
                            <p className="pb-1 pt-3 text-label-12 text-tertiary">{indexGroup}</p>
                        )}
                        <button
                            type="button"
                            aria-current={active === id ? "location" : undefined}
                            onClick={() => {
                                onPick(id);
                                scrollToSection(document.getElementById(sectionElementId(id)));
                            }}
                            className={cn(
                                "w-full truncate rounded-sm py-1 text-left text-copy-13 text-muted-foreground outline-none transition-colors duration-fast hover:text-foreground focus-visible:focus-ring",
                                active === id && "text-foreground",
                            )}
                        >
                            {title}
                        </button>
                    </li>
                ))}
            </ul>
        </nav>
    );
}

/** Scrolls the index itself, never the page, so the section being read stays listed. */
function useActiveInView(listRef: RefObject<HTMLUListElement | null>, active?: string) {
    useEffect(() => {
        const list = listRef.current;
        const item = active ? list?.querySelector<HTMLElement>("[aria-current]") : null;
        if (!list || !item) return;
        const top = item.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop;
        if (top < list.scrollTop) list.scrollTop = top;
        else if (top + item.offsetHeight > list.scrollTop + list.clientHeight) {
            list.scrollTop = top + item.offsetHeight - list.clientHeight;
        }
    }, [listRef, active]);
}

/** Scrolls to the section named, once it is on the page, and again whenever another is named. */
function useOpenSection(id: string | undefined) {
    useEffect(() => {
        if (id) scrollToSection(document.getElementById(sectionElementId(id)));
    }, [id]);
}

/**
 * Scrolls only the section's own scroll container. `scrollIntoView` would also scroll every clipped
 * ancestor, shifting the canvas panel out of its frame and leaving a gap under it.
 */
function scrollToSection(element: HTMLElement | null) {
    if (!element) return;
    const scroller = scrollParent(element);
    const offset = Number.parseFloat(getComputedStyle(element).scrollMarginTop) || 0;
    const scrollerTop = scroller === document.scrollingElement ? 0 : scroller.getBoundingClientRect().top;
    const top = element.getBoundingClientRect().top - scrollerTop + scroller.scrollTop - offset;
    scroller.scrollTo({ top, behavior: "smooth" });
}

function scrollParent(element: HTMLElement): Element {
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
        if (/(auto|scroll)/.test(getComputedStyle(parent).overflowY)) return parent;
    }
    return document.scrollingElement ?? document.documentElement;
}

/** The filter's text and the sections and settings it hides, worked out as the person types. */
function useSectionFilter(listRef: RefObject<HTMLDivElement | null>) {
    const [filter, setFilter] = useState<{
        query: string;
        hidden: ReadonlySet<string>;
        hiddenSettings: ReadonlySet<string>;
    }>(() => ({ query: "", hidden: new Set(), hiddenSettings: new Set() }));
    const change = (query: string) =>
        setFilter({
            query,
            hidden: hiddenSections(listRef.current, query),
            hiddenSettings: hiddenSettings(listRef.current, query),
        });
    return [filter, change] as const;
}

/**
 * The section being read: the last one whose heading has passed under the sticky header, or the
 * last section once the page is scrolled to its end. A section picked from the index stays active
 * while its scroll plays out, even when the page ends before its heading can reach the top.
 */
function useActiveSection(listRef: RefObject<HTMLDivElement | null>, visibleIds: string) {
    const [active, setActive] = useState<string>();
    const picked = useRef<string | undefined>(undefined);
    useEffect(() => {
        const list = listRef.current;
        // Nothing to track while the filter hides every section; re-runs as sections come and go.
        if (!list || visibleIds === "") return;
        const scroller = scrollParent(list);
        const target = scroller === document.scrollingElement ? window : scroller;
        const update = () => setActive(picked.current ?? readingSection(list, scroller));
        const release = () => {
            picked.current = undefined;
        };
        update();
        target.addEventListener("scroll", update, { passive: true });
        target.addEventListener("wheel", release, { passive: true });
        target.addEventListener("touchstart", release, { passive: true });
        target.addEventListener("keydown", release, { passive: true });
        return () => {
            target.removeEventListener("scroll", update);
            target.removeEventListener("wheel", release);
            target.removeEventListener("touchstart", release);
            target.removeEventListener("keydown", release);
        };
    }, [listRef, visibleIds]);
    const pick = (id: string) => {
        picked.current = id;
        setActive(id);
    };
    return [active, pick] as const;
}

function readingSection(list: HTMLElement, scroller: Element) {
    const sections = [...list.querySelectorAll<HTMLElement>("[data-settings-section]:not([hidden])")];
    const last = sections.at(-1);
    if (!last) return undefined;
    if (scroller.scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2)
        return last.dataset.settingsSection;
    const scrollerTop = scroller === document.scrollingElement ? 0 : scroller.getBoundingClientRect().top;
    const line = scrollerTop + (Number.parseFloat(getComputedStyle(last).scrollMarginTop) || 0) + 16;
    const passed = sections.filter((section) => section.getBoundingClientRect().top <= line);
    return (passed.at(-1) ?? sections[0]).dataset.settingsSection;
}

/** "/" focuses the filter, unless someone is already typing somewhere. */
function useSlashToFocus(inputRef: RefObject<HTMLInputElement | null>) {
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            // Key events can target the document itself, which has no `closest`.
            const target = event.target instanceof Element ? event.target : null;
            const typing = target?.closest("input, textarea, select, [contenteditable=true]");
            if (event.key !== "/" || typing || event.metaKey || event.ctrlKey) return;
            event.preventDefault();
            inputRef.current?.focus();
        };
        document.addEventListener("keydown", onKeyDown);
        return () => document.removeEventListener("keydown", onKeyDown);
    }, [inputRef]);
}
