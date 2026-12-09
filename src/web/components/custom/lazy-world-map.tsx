import { type ComponentProps, lazy, Suspense } from "react";
import { Skeleton } from "@/web/components/ui/skeleton";
import type WorldMap from "./world-map";

const LoadedWorldMap = lazy(() => import("./world-map"));

/** The world map, whose path data is large, loaded with the Security tab rather than with the page. */
export default function LazyWorldMap(props: ComponentProps<typeof WorldMap>) {
    return (
        <Suspense fallback={<Skeleton className="aspect-[1000/444] w-full rounded-lg" />}>
            <LoadedWorldMap {...props} />
        </Suspense>
    );
}
