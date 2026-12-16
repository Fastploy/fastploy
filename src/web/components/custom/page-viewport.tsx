import { useMatches } from "@tanstack/react-router";
import { type ReactNode, useEffect } from "react";
import { useIsCanvasRoute } from "@/web/lib/hooks/use-project-route";
import { watchScrollActivity } from "@/web/lib/utils/scroll-activity.utils";
import { cn } from "@/web/lib/utils/utils";

export default function PageViewport({ children }: { children: ReactNode }) {
    useEffect(() => watchScrollActivity(document), []);
    // A Project's canvas, and a page whose route asks for it (Alerts), fill the whole panel; the rest sit in the column.
    const fullPanel = useMatches({ select: (matches) => matches.some((match) => match.staticData?.fullPanel) });
    const isProject = useIsCanvasRoute() || fullPanel;
    const isConsole = useMatches({ select: (matches) => matches.some((match) => match.staticData?.console) });
    return (
        <div className={cn("flex min-w-0 flex-1", isProject ? "min-h-0" : "justify-center")}>
            {/* The design's page column (design-pages.css; the console's wider one), or the whole panel for a canvas. */}
            <div
                className={cn(
                    "w-full min-w-0",
                    isProject ? "flex min-h-0 flex-1 flex-col" : cn("page", isConsole && "operator"),
                )}
            >
                {children}
            </div>
        </div>
    );
}
