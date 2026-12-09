import { type PointerEvent, type ReactNode, useState } from "react";
import { cn } from "@/web/lib/utils/utils";
import { CountryFlag } from "./country";
import { countryName } from "./country.utils";
import { COUNTRY_POINTS, COUNTRY_SHAPES, WORLD_MAP_SIZE } from "./world-map.data";

const shapes = Object.entries(COUNTRY_SHAPES);
const points = Object.entries(COUNTRY_POINTS);

type Hover = { code: string; x: number; y: number };
const TOOLTIP_HALF_WIDTH = 90;

/**
 * The world as one SVG, each country filled by `tone`. Hovering shows the country's flag, name and `detail`;
 * clicking calls `onSelect`. The map is a picture for pointers: every page that shows it also lists the same
 * countries as text for keyboards and screen readers.
 */
export default function WorldMap({
    tone,
    detail,
    onSelect,
    className,
}: {
    tone: (code: string) => string;
    detail?: (code: string) => ReactNode;
    onSelect?: (code: string) => void;
    className?: string;
}) {
    const [hover, setHover] = useState<Hover>();
    const track = (event: PointerEvent<SVGSVGElement>) => {
        const code = (event.target as Element).getAttribute("data-country");
        if (!code) return setHover(undefined);
        const box = event.currentTarget.getBoundingClientRect();
        // Kept inside the map, so a tooltip at its edge is never cut off.
        const x = Math.min(Math.max(event.clientX - box.left, TOOLTIP_HALF_WIDTH), box.width - TOOLTIP_HALF_WIDTH);
        setHover({ code, x, y: event.clientY - box.top });
    };
    const select = (event: { target: EventTarget }) => {
        const code = (event.target as Element).getAttribute("data-country");
        if (code) onSelect?.(code);
    };
    const countryClass = (code: string) =>
        cn(
            "stroke-background transition-[fill,opacity] duration-fast",
            tone(code),
            onSelect && "cursor-pointer",
            hover && hover.code !== code && "opacity-80",
        );
    return (
        <div className={cn("relative", className)}>
            <svg
                viewBox={`0 0 ${WORLD_MAP_SIZE.width} ${WORLD_MAP_SIZE.height}`}
                className="h-auto w-full"
                aria-hidden="true"
                onPointerMove={track}
                onPointerLeave={() => setHover(undefined)}
                onClick={select}
            >
                {shapes.map(([code, path]) => (
                    <path key={code} data-country={code} d={path} strokeWidth={0.5} className={countryClass(code)} />
                ))}
                {points.map(([code, [x, y]]) => (
                    <circle
                        key={code}
                        data-country={code}
                        cx={x}
                        cy={y}
                        r={2.6}
                        strokeWidth={0.8}
                        className={countryClass(code)}
                    />
                ))}
            </svg>
            {hover && (
                <div
                    className="pointer-events-none absolute z-raised flex -translate-x-1/2 items-center gap-2 whitespace-nowrap rounded-md border bg-popover px-3 py-2 text-copy-13 text-popover-foreground shadow-md"
                    style={{ left: hover.x, top: hover.y - 44 }}
                >
                    <CountryFlag code={hover.code} />
                    <span className="text-foreground">{countryName(hover.code)}</span>
                    {detail && <span className="text-muted-foreground tabular-nums">{detail(hover.code)}</span>}
                </div>
            )}
        </div>
    );
}
