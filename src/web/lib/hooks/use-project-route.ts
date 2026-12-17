import { useRouter } from "@tanstack/react-router";
import { useMemo, useSyncExternalStore } from "react";
import { usePageLocation } from "@/web/lib/hooks/use-page-location";

/**
 * The IDs a Project route names: `/:project/:environment/:app/:tab` and `/:project/:environment/stacks/:stack/:tab`.
 * Every other page names none of them.
 */
export interface ProjectRoute {
    projectId?: string;
    environmentId?: string;
    appId?: string;
    stackId?: string;
    tab?: string;
}

/**
 * The Project route the page is on, read from the path with the router's own matching. The shell and the hooks deep in
 * an App's tabs read it from anywhere, outside any route's match too.
 */
export function useProjectRoute(): ProjectRoute {
    const router = useRouter();
    const pathname = usePageLocation((location) => location.pathname);
    return useMemo(() => ({ ...router.getMatchedRoutes(pathname)[1] }), [router, pathname]);
}

export const PHONE_QUERY = "(max-width: 767px)";

/** The phone query, where the browser has one (a test's DOM has none). */
const phoneMedia = () => window.matchMedia?.(PHONE_QUERY);

const subscribePhone = (onChange: () => void) => {
    const media = phoneMedia();
    media?.addEventListener("change", onChange);
    return () => media?.removeEventListener("change", onChange);
};

/** Whether the screen is phone-sized, known from the first render. */
export const usePhoneScreen = () =>
    useSyncExternalStore(
        subscribePhone,
        () => phoneMedia()?.matches ?? false,
        () => false,
    );

/** A Project's id is a UUID; any other lone path segment is a page that does not exist, not a Project. */
const PROJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether the route is inside a Project, so the sidebar marks Projects; a 404 at a lone segment is not. */
export function useInProject() {
    const { projectId, environmentId } = useProjectRoute();
    return !!environmentId || (projectId !== undefined && PROJECT_ID.test(projectId));
}

/**
 * Whether the route shows an Environment's canvas: an App opens in the canvas's panel, never on a page of its own. A
 * bare Project path is its canvas too, before it moves to the Environment it opens, so the shell never changes under it.
 */
export function useIsCanvasRoute() {
    const { projectId, environmentId, stackId } = useProjectRoute();
    if (!projectId || stackId) return false;
    return !!environmentId || PROJECT_ID.test(projectId);
}
