import { type ParsedLocation, useRouterState } from "@tanstack/react-router";

/**
 * The location of the page on screen. While a navigation waits for the next page's code and first reads, the page
 * stays and still reads its own URL here, so it does not re-render against the next one; the sidebar marks the next
 * page meanwhile from `useLocation`, which already has it.
 */
export function usePageLocation<T extends string>(select: (location: ParsedLocation) => T): T {
    return useRouterState({ select: (state) => select(state.resolvedLocation ?? state.location) }) as T;
}
