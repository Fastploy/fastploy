import type { ReactNode } from "react";
import { environmentLabel } from "@/shared/format/environment";
import type { DeploymentStatus } from "@/shared/model/deployment-info.model";
import { describeStatus } from "@/shared/status/registry";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Link } from "@/web/components/ui/link";
import { Loader } from "@/web/components/ui/loader";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import type { CellState } from "@/web/lib/utils/app-state.utils";
import { cn } from "@/web/lib/utils/utils";

/** The words a cell's tooltip leads with, and the line under them. */
function cellWords(cell: CellState, status: DeploymentStatus | undefined, environmentName: string) {
    if (cell === "attn") return { label: "Last deploy failed", sub: "Still serving the previous Deployment" };
    return {
        label: status ? describeStatus("app", status).label : "Checking…",
        sub: environmentLabel(environmentName),
    };
}

/**
 * One App as the design's cell: its glyph, its live state on the bottom edge, its name and state on hover. `mark`
 * draws the App's own logo instead of the glyph, as a Project card does; `named` writes the name beside it, where a
 * row has the room.
 */
export function AppCell({
    href,
    name,
    environmentName,
    cell,
    status,
    mark,
    named = false,
}: {
    href: string;
    name: string;
    environmentName: string;
    cell: CellState;
    status: DeploymentStatus | undefined;
    mark?: ReactNode;
    named?: boolean;
}) {
    const { label, sub } = cellWords(cell, status, environmentName);
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <Link
                    href={href}
                    aria-label={`${name} in ${environmentLabel(environmentName)}: ${label}`}
                    className={cn("cell z-raised focus-visible:focus-ring", cell, named && "named")}
                >
                    {cell === "deploying" ? <Loader /> : (mark ?? <ProductIcon.app aria-hidden="true" />)}
                    {named && <span className="cell-name">{name}</span>}
                </Link>
            </TooltipTrigger>
            <TooltipContent>
                {name} · {label}
                <span className="tip-sub">{sub}</span>
            </TooltipContent>
        </Tooltip>
    );
}

/** The last cell of a line that has more Apps than it shows: how many, and their names on hover. */
export function MoreCell({ names }: { names: string[] }) {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <button
                    type="button"
                    className="cell more z-raised focus-visible:focus-ring"
                    aria-label={`${names.length} more Apps: ${names.join(", ")}`}
                >
                    +{names.length}
                </button>
            </TooltipTrigger>
            <TooltipContent>
                {names.length} more Apps
                <span className="tip-sub">{names.join(", ")}</span>
            </TooltipContent>
        </Tooltip>
    );
}
