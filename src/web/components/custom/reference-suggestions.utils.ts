import { referenceVariable } from "@/shared/utils/reference-variable.utils";

/** A value a variable can reference: `${{service.NAME}}`, with `environment` as the service of a shared variable. */
export type ReferenceOption = { service: string; name: string; detail?: string };

/** The reference being typed before the caret: where its `${{` starts and what follows it. */
export function referenceQuery(text: string, caret: number): { start: number; query: string } | undefined {
    const before = text.slice(0, caret);
    const start = before.lastIndexOf("${{");
    if (start === -1) return undefined;
    const query = before.slice(start + 3);
    if (query.includes("}}") || /\s/.test(query)) return undefined;
    return { start, query };
}

/** Those whose `service.NAME` holds the query, the ones it starts first; at most `limit`. */
export function matchingReferences(options: ReferenceOption[], query: string, limit = 8): ReferenceOption[] {
    const needle = query.toLowerCase();
    const keyed = options.map((option) => ({ option, key: `${option.service}.${option.name}`.toLowerCase() }));
    return keyed
        .filter(({ key }) => key.includes(needle))
        .sort((left, right) => Number(!left.key.startsWith(needle)) - Number(!right.key.startsWith(needle)))
        .slice(0, limit)
        .map(({ option }) => option);
}

/** The text with the typed `${{…` replaced by the whole reference, and the caret after it. */
export function insertReference(text: string, start: number, caret: number, option: ReferenceOption) {
    const reference = referenceVariable(option.service, option.name);
    // A `}}` right after the caret closes the reference being typed, so it goes too.
    const end = text.startsWith("}}", caret) ? caret + 2 : caret;
    return { text: text.slice(0, start) + reference + text.slice(end), caret: start + reference.length };
}
