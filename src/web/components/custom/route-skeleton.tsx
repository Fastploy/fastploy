import { PageSkeleton } from "@/web/components/custom/page-header";
import { useIsCanvasRoute } from "@/web/lib/hooks/use-project-route";

/**
 * The canvas while its Environment or its code loads: the canvas's dotted ground, empty. Nodes stand where the layout
 * puts them, which nothing knows before the Environment answers, so no stand-in boxes appear and jump.
 */
export function CanvasSkeleton() {
    return <div className="canvas canvas-loading" role="status" aria-busy="true" aria-label="Loading the canvas" />;
}

/**
 * What the page area shows while the page on its way loads: the canvas's ground on a canvas route, where a page's
 * title and list would give way to the canvas, and the page skeleton anywhere else.
 */
export function RouteSkeleton() {
    return useIsCanvasRoute() ? <CanvasSkeleton /> : <PageSkeleton />;
}
