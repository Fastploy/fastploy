export const normalizedQuery = (query: string) => query.trim().toLowerCase();

/**
 * Whether an element mentions the query in its words: its text and the terms of every setting in it, rare ones out of
 * sight included.
 */
function mentions(element: Element, needle: string) {
    const terms = [element, ...element.querySelectorAll("[data-setting-terms]")].map(
        (item) => item.getAttribute("data-setting-terms") ?? "",
    );
    return `${element.textContent ?? ""} ${terms.join(" ")}`.toLowerCase().includes(needle);
}

/** Sections that do not mention the query, matched against what is rendered, so labels and help count. */
export function hiddenSections(list: HTMLElement | null, query: string) {
    const needle = normalizedQuery(query);
    const hidden = new Set<string>();
    if (!needle) return hidden;
    for (const element of list?.querySelectorAll<HTMLElement>("[data-settings-section]") ?? []) {
        if (!mentions(element, needle) && element.dataset.settingsSection) hidden.add(element.dataset.settingsSection);
    }
    return hidden;
}

/**
 * Settings that do not mention the query. A section whose title matches, or a setting whose own terms match, keeps
 * everything in it, so a card found by its title shows all its fields.
 */
export function hiddenSettings(list: HTMLElement | null, query: string) {
    const needle = normalizedQuery(query);
    const hidden = new Set<string>();
    if (!needle) return hidden;
    for (const element of list?.querySelectorAll<HTMLElement>("[data-setting]") ?? []) {
        const keptByParent = sectionTitleMatches(element, needle) || ownTermsMatch(element.parentElement, needle);
        if (!keptByParent && !mentions(element, needle) && element.dataset.setting) hidden.add(element.dataset.setting);
    }
    return hidden;
}

function sectionTitleMatches(element: Element, needle: string) {
    const title = element.closest("[data-settings-section]")?.getAttribute("data-section-title") ?? "";
    return title.toLowerCase().includes(needle);
}

function ownTermsMatch(from: Element | null, needle: string): boolean {
    const setting = from?.closest("[data-setting]");
    if (!setting) return false;
    if ((setting.getAttribute("data-setting-terms") ?? "").toLowerCase().includes(needle)) return true;
    return ownTermsMatch(setting.parentElement, needle);
}
