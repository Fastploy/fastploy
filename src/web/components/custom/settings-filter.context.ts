import { createContext, type ReactNode, useContext, useId } from "react";

export type SettingsFilter = {
    query: string;
    /** Whether rarely changed settings show without a query naming them. */
    showAll: boolean;
    /** Settings the query hides, by their `Setting` ID. */
    hidden: ReadonlySet<string>;
    /** Counts a rare setting out of sight until the returned function is called. */
    reportHidden: (id: string) => () => void;
};

/** Outside a filterable page every setting shows. */
export const SettingsFilterContext = createContext<SettingsFilter>({
    query: "",
    showAll: true,
    hidden: new Set(),
    reportHidden: () => () => undefined,
});

/**
 * The attributes that make an element one setting the filter shows or hides on its own. `terms` are the words it is
 * also found by, such as "uid" for the user it runs as; they count for every setting inside it. A card passes its title,
 * which counts only when it is plain text.
 */
export function useSetting(terms?: ReactNode) {
    const id = useId();
    const { hidden } = useContext(SettingsFilterContext);
    const text = typeof terms === "string" ? terms : undefined;
    return { "data-setting": id, "data-setting-terms": text, hidden: hidden.has(id) };
}
