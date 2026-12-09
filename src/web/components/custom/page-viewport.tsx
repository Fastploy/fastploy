import { type ReactNode, useEffect } from "react";
import { useIsCanvasRoute } from "@/web/lib/hooks/use-project-route";
import { watchScrollActivity } from "@/web/lib/utils/scroll-activity.utils";
import { cn } from "@/web/lib/utils/utils";

export default function PageViewport({ children }: { children: ReactNode }) {
    useEffect(() => watchScrollActivity(document), []);
    const isProject = useIsCanvasRoute();
    return (
        <div className={cn("flex min-w-0 flex-1", isProject ? "min-h-0" : "justify-center")}>
            <div
                className={cn(
                    "w-full min-w-0",
                    isProject ? "flex min-h-0 flex-1 flex-col" : "max-w-content px-page-gutter py-6",
                )}
            >
                {children}
            </div>
        </div>
    );
}
