import type { Edge, EdgeProps } from "@xyflow/react";
import { createContext, useContext } from "react";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { ACTIVE } from "@/web/pages/project/app/$appId/overview/deployments.utils";
import type { TrafficEdgeData } from "./project-network-graph.utils";

/** The App whose card the pointer rests on or the keyboard is on, whose lines move. */
export const AimedAppContext = createContext<string | undefined>(undefined);

/**
 * A request path: a quiet line and its head, and short pulses that run along it toward the service being called while
 * that says something: an App at either end is open, aimed at or deploying. With an App open the other lines are faint
 * and stay at rest. A line at rest costs no animation, however many the canvas has.
 */
export function TrafficEdge({
    source,
    target,
    data,
}: Pick<EdgeProps<Edge<TrafficEdgeData>>, "source" | "target" | "data">) {
    const aimed = useContext(AimedAppContext);
    const deploying = useAppStatus((state) =>
        [source, target].some((id) => {
            const status = state.appStatus.get(id)?.deploymentStatus;
            return status !== undefined && ACTIVE.has(status);
        }),
    );
    if (!data?.route) return null;
    const moving = data.onPath ?? (deploying || aimed === source || aimed === target);
    return (
        <g className={moving ? "fastploy-traffic-moving" : undefined}>
            <path d={data.route.d} className="fastploy-traffic-line" />
            <path d={data.route.d} className="fastploy-traffic-pulse" />
            <path d={data.route.head} className="fastploy-traffic-head" />
        </g>
    );
}
