import { useNavigate } from "@tanstack/react-router";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { appPath, stackPath } from "@/shared/utils/dashboard-paths.utils";
import { usePageLocation } from "@/web/lib/hooks/use-page-location";
import { type ProjectRoute, useProjectRoute } from "@/web/lib/hooks/use-project-route";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";

/** An App's or a Stack's path at `tab`: their tab is the route's last segment. */
function tabPath({ projectId = "", environmentId = "", appId = "", stackId }: ProjectRoute, tab: string) {
    return stackId
        ? stackPath({ projectId, environmentId, stackId, tab })
        : appPath({ projectId, environmentId, appId, tab });
}

/**
 * For tabs whose data is already loaded: the tab opens at once from the URL, without scrolling, and the URL
 * replaces the current history entry. An App's and a Stack's tab is the route's last segment
 * (`/:project/:environment/:app/:tab`); any other page's is `?tabName=`. The rest of the query and the hash stay.
 */
export function useTabNavigation(fallbackTab = "overview") {
    const navigate = useNavigate();
    const route = useProjectRoute();
    const searchParams = useSearchParams();
    const hash = usePageLocation((location) => location.hash);
    const pathname = usePageLocation((location) => location.pathname);
    const inPath = Boolean(route.appId ?? route.stackId);
    const tab = (inPath ? route.tab : searchParams.get("tabName")) ?? fallbackTab;
    /** Opens `nextTab`, at one of its sections when given: the section is the URL's fragment. */
    const selectTab = (nextTab: string, section?: string) => {
        if (nextTab === tab && section === undefined) return;
        const params = new URLSearchParams(searchParams.toString());
        if (!inPath) params.set("tabName", nextTab);
        const query = params.size ? `?${params}` : "";
        const fragment = section ?? hash;
        const href = `${inPath ? tabPath(route, nextTab) : pathname}${query}${fragment ? `#${fragment}` : ""}`;
        CatchUtils.detach(navigate({ href, replace: true, resetScroll: false }), "Switching the tab");
    };
    return [tab, selectTab] as const;
}
