import { useNavigate } from "@tanstack/react-router";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { usePageLocation } from "@/web/lib/hooks/use-page-location";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";

/** What Monitoring shows: every Compute, one Compute, or one of its Servers, whose name is unique only there. */
export type MonitoringScope = { computeId?: string; serverName?: string };

/** A link to Monitoring on one Compute, or on one of its Servers, as a Server's details open it. */
export function monitoringHref({ computeId, serverName }: MonitoringScope) {
    const params = new URLSearchParams();
    if (computeId) params.set("compute", computeId);
    if (computeId && serverName) params.set("server", serverName);
    return params.size ? `/monitoring?${params}` : "/monitoring";
}

/**
 * The scope as `?compute=` and `?server=` name it, so a link keeps it and a reload shows the same; a Server without its
 * Compute names nothing. Choosing replaces the page's entry, as a filter does.
 */
export function useMonitoringScope() {
    const navigate = useNavigate();
    const searchParams = useSearchParams();
    const pathname = usePageLocation((location) => location.pathname);
    const computeId = searchParams.get("compute") || undefined;
    const scope: MonitoringScope = { computeId, serverName: (computeId && searchParams.get("server")) || undefined };
    const choose = (next: MonitoringScope) => {
        const href = monitoringHref(next).replace("/monitoring", pathname);
        CatchUtils.detach(navigate({ href, replace: true, resetScroll: false }), "Choosing what Monitoring shows");
    };
    return [scope, choose] as const;
}
