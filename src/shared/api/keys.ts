import type { Contract } from "./contract";

/** A change invalidates every query whose key begins with one of its prefixes. */
export type KeyPrefix = readonly unknown[];

type KeyInput = { params?: Record<string, unknown>; query?: Record<string, unknown> };

function segments(contract: Pick<Contract, "path">, params: Record<string, unknown> = {}) {
    return contract.path
        .split("/")
        .filter(Boolean)
        .map((segment) => (segment.startsWith(":") ? String(params[segment.slice(1)] ?? "") : segment));
}

/** `[surface, ...path segments, query]`, so `["app", "apps", "app-web"]` refreshes everything about one App. */
export const keys = {
    /** The key of a query: `GET /apps/:appId/ports` for `app-web` is `["app", "apps", "app-web", "ports", {}]`. */
    of(contract: Pick<Contract, "surface" | "path">, input: KeyInput = {}): KeyPrefix {
        return [contract.surface, ...segments(contract, input.params), input.query ?? {}];
    },
    /** The same key without its query, which every query of that path under those parameters starts with. */
    prefix(contract: Pick<Contract, "surface" | "path">, params: Record<string, unknown> = {}): KeyPrefix {
        return [contract.surface, ...segments(contract, params)];
    },
};
