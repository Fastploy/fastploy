import { useNavigate } from "@tanstack/react-router";
import { useCallback, useMemo } from "react";
import type * as z from "zod";
import { queryOf } from "@/shared/api/query";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { usePageLocation } from "@/web/lib/hooks/use-page-location";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";

type Search = z.ZodObject;
type SearchValue = string | number | boolean | Date | readonly (string | number)[] | null | undefined;

/** The filters the address holds: each one its schema accepts, and the defaults of the rest. */
function readSearch<S extends Search>(schema: S, params: URLSearchParams): z.output<S> {
    const kept = Object.entries(queryOf(schema, params)).filter(
        ([name, value]) => (schema.shape[name] as z.ZodType | undefined)?.safeParse(value).success,
    );
    return schema.parse(Object.fromEntries(kept));
}

function asText(value: Exclude<SearchValue, readonly unknown[] | null | undefined>) {
    return value instanceof Date ? value.toISOString() : String(value);
}

/** Writes `changes` into `params`: a cleared filter is removed, a list repeats its key, the rest keep their place. */
function writeSearch(params: URLSearchParams, changes: Record<string, SearchValue>) {
    const next = new URLSearchParams(params.toString());
    for (const [name, value] of Object.entries(changes)) {
        if (Array.isArray(value)) {
            next.delete(name);
            for (const item of value) next.append(name, String(item));
        } else if (value === undefined || value === null || value === "") next.delete(name);
        else next.set(name, asText(value as Exclude<SearchValue, readonly unknown[] | null | undefined>));
    }
    return next;
}

/**
 * A list's filters, typed by `schema` and kept in the address, so a filtered list can be shared and survives a
 * reload; the API filters, never the client.
 */
export function useListSearch<S extends Search>(schema: S) {
    const params = useSearchParams();
    const navigate = useNavigate();
    const pathname = usePageLocation((location) => location.pathname);
    const values = useMemo(() => readSearch(schema, new URLSearchParams(params.toString())), [schema, params]);
    const setSearch = useCallback(
        (changes: Partial<Record<keyof z.input<S> & string, SearchValue>>) => {
            const query = writeSearch(new URLSearchParams(params.toString()), changes).toString();
            CatchUtils.detach(
                navigate({ href: query ? `${pathname}?${query}` : pathname, replace: true, resetScroll: false }),
                "Updating the list's search",
            );
        },
        [params, pathname, navigate],
    );
    return [values, setSearch] as const;
}
