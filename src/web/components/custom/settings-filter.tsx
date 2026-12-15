import { type ReactNode, useContext, useEffect, useId } from "react";
import { type SettingsFilter, SettingsFilterContext, useSetting } from "./settings-filter.context";
import { normalizedQuery } from "./settings-filter.utils";

export function SettingsFilterProvider({ value, children }: { value: SettingsFilter; children: ReactNode }) {
    return <SettingsFilterContext.Provider value={value}>{children}</SettingsFilterContext.Provider>;
}

/** One setting the filter shows or hides on its own, such as a field or a group of fields (`useSetting`). */
export function Setting({ terms, children }: { terms?: string; children: ReactNode }) {
    return <div {...useSetting(terms)}>{children}</div>;
}

/**
 * A setting few Apps change, out of sight until "Show all settings", a filter that names it, or a value of its own
 * (`set`) brings it up. While hidden it leaves its terms on the page, so the filter still finds its section.
 */
export function RareSetting({ terms, set = false, children }: { terms: string; set?: boolean; children: ReactNode }) {
    const id = useId();
    const { query, showAll, reportHidden } = useContext(SettingsFilterContext);
    const needle = normalizedQuery(query);
    const shown = showAll || set || (needle !== "" && terms.toLowerCase().includes(needle));
    useEffect(() => (shown ? undefined : reportHidden(id)), [shown, id, reportHidden]);
    if (!shown) return <div hidden data-setting-terms={terms} />;
    return <Setting terms={terms}>{children}</Setting>;
}
