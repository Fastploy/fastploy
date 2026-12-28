import { useMatches } from "@tanstack/react-router";
import { type ReactNode, useEffect } from "react";
import { useIsCanvasRoute } from "@/web/lib/hooks/use-project-route";
import { watchScrollActivity } from "@/web/lib/utils/scroll-activity.utils";
import { cn } from "@/web/lib/utils/utils";

/** The page's scroller (`.content`): the router keeps its place per page and opens each new page at its top. */
export const PAGE_SCROLL_ID = "page-scroll";

export default function PageViewport({ children }: { children: ReactNode }) {
    useEffect(() => watchScrollActivity(document), []);
    // A Project's canvas, and a page whose route asks for it (Alerts), fill the whole panel; the rest sit in the column.
    const fullPanel = useMatches({ select: (matches) => matches.some((match) => match.staticData?.fullPanel) });
    const isProject = useIsCanvasRoute() || fullPanel;
    const isConsole = useMatches({ select: (matches) => matches.some((match) => match.staticData?.console) });
    return (
        <div
            id={PAGE_SCROLL_ID}
            data-scroll-restoration-id={PAGE_SCROLL_ID}
            className={cn("content flex min-w-0", !isProject && "scrolls justify-center")}
        >
            {/* The design's page column (design-pages.css; the console's wider one), as tall as what it holds so its
                bottom padding stays below the last row, or the whole panel for a canvas. */}
            <div
                className={cn(
                    "w-full min-w-0",
                    isProject ? "flex min-h-0 flex-1 flex-col" : cn("page self-start", isConsole && "operator"),
                )}
            >
                {children}
            </div>
        </div>
    );
}
