import { useNavigate } from "@tanstack/react-router";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { usePageLocation } from "@/web/lib/hooks/use-page-location";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";

/** The Server whose details are open, as `?server=` names it, so a link from the Compute list opens it. */
export function useServerParam() {
    const navigate = useNavigate();
    const searchParams = useSearchParams();
    const pathname = usePageLocation((location) => location.pathname);
    const open = searchParams.get("server") ?? undefined;
    const set = (name: string | undefined) => {
        const params = new URLSearchParams(searchParams.toString());
        if (name) params.set("server", name);
        else params.delete("server");
        const query = params.size ? `?${params}` : "";
        CatchUtils.detach(
            navigate({ href: `${pathname}${query}`, replace: true, resetScroll: false }),
            "Opening the Server",
        );
    };
    return [open, set] as const;
}
