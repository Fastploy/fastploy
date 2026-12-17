import { useMemo } from "react";
import type { ProjectSummary } from "@/shared/contracts/app/projects";
import { cn } from "@/web/lib/utils/utils";
import { INTERNET_ROW } from "@/web/pages/project/$projectId/project-network-graph.utils";
import { INTERNET_FIRST_ROW, INTERNET_PILL, minimapLayout } from "./project-minimap.utils";
import type { ProjectApp } from "./projects.utils";

/**
 * The Project's canvas in miniature above its card: the Apps of the Environment the canvas opens on, as quiet cards
 * where the canvas lays them out, with the Internet card and the lines between them. A failed deploy that still serves
 * gets the cell's red corner dot; a deploy under way rings its card. Decoration only: the card says it all in words.
 */
export function ProjectMinimap({ preview, apps }: { preview: ProjectSummary["canvasPreview"]; apps: ProjectApp[] }) {
    const map = useMemo(
        () =>
            minimapLayout(
                apps
                    .filter(({ environmentId }) => environmentId === preview.environmentId)
                    .map(({ id, cell, appType, public: reached }) => ({
                        id,
                        cell,
                        public: reached,
                        database: appType !== "APP",
                    })),
                preview.connections,
            ),
        [apps, preview],
    );
    return (
        <div className="minimap" aria-hidden="true">
            {map && (
                <svg className="mm-art" viewBox={map.viewBox} preserveAspectRatio="xMidYMid meet" aria-hidden="true">
                    {map.edges.map(({ key, path, public: reached }) => (
                        <path key={key} className={cn("mm-edge", reached && "pub")} d={path} />
                    ))}
                    {map.internet && <InternetCard card={map.internet} />}
                    {map.nodes.map((node) => (
                        <g key={node.id}>
                            <rect
                                className={cn("mm-node", node.cell)}
                                x={node.x}
                                y={node.y}
                                width={node.width}
                                height={node.height}
                                rx="24"
                            />
                            <rect className="mm-mark" x={node.x + 18} y={node.y + 20} width="34" height="34" rx="9" />
                            <rect className="mm-text" x={node.x + 66} y={node.y + 30} width="110" height="14" rx="7" />
                            <rect
                                className="mm-text sub"
                                x={node.x + 18}
                                y={node.y + 82}
                                width="150"
                                height="12"
                                rx="6"
                            />
                            {node.cell === "attn" && (
                                <circle className="mm-attn" cx={node.x + node.width - 6} cy={node.y + 6} r="26" />
                            )}
                        </g>
                    ))}
                </svg>
            )}
        </div>
    );
}

/** The Internet card: one pill per App it reaches. */
function InternetCard({ card }: { card: { x: number; y: number; width: number; height: number; rows: string[] } }) {
    return (
        <>
            <rect className="mm-node" x={card.x} y={card.y} width={card.width} height={card.height} rx="24" />
            {card.rows.map((appId, row) => (
                <rect
                    key={appId}
                    className="mm-dom"
                    x={card.x + 16}
                    y={card.y + INTERNET_FIRST_ROW + row * INTERNET_ROW}
                    width={card.width - 32}
                    height={INTERNET_PILL}
                    rx="8"
                />
            ))}
        </>
    );
}
