import { useNavigate } from "@tanstack/react-router";
import { useCallback, useMemo } from "react";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { usePageLocation } from "@/web/lib/hooks/use-page-location";

export function useSearchParams(): URLSearchParams {
    const search = usePageLocation((location) => location.searchStr);
    return useMemo(() => new URLSearchParams(search), [search]);
}

/**
 * Sets one query parameter on the page on screen, in place. The path goes in the link: the router reads a link of
 * only `?view=builds` from the root, which opened the Overview.
 */
export function useSetSearchParam(param: string) {
    const navigate = useNavigate();
    const pathname = usePageLocation((location) => location.pathname);
    const searchParams = useSearchParams();
    return useCallback(
        (value: string) => {
            const params = new URLSearchParams(searchParams);
            params.set(param, value);
            CatchUtils.detach(
                navigate({ href: `${pathname}?${params}`, replace: true, resetScroll: false }),
                `show ${param} ${value}`,
            );
        },
        [navigate, pathname, searchParams, param],
    );
}
