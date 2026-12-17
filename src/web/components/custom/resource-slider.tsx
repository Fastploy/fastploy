import type { ComponentProps, CSSProperties } from "react";
import { cn } from "@/web/lib/utils/utils";

/** What FormControl hands its child. */
type ControlProps = Pick<ComponentProps<"input">, "id" | "aria-describedby" | "aria-invalid">;

/**
 * A native range over a list of stops, so it snaps to them and works with the keyboard and on touch. Each stop keeps
 * its own value; the slider only moves between them. The design's `.range` draws the track, the fill up to the
 * current stop, and a tick and label under each stop.
 */
export function ResourceSlider({
    marks,
    value,
    onChange,
    format,
    tick,
    disabled,
    className,
    ...control
}: ControlProps & {
    marks: (number | null)[];
    value: unknown;
    onChange: (value: number | null) => void;
    /** The value in words, for the reading beside the label and screen readers. */
    format: (value: number | null) => string;
    /** The short label under each stop. */
    tick: (value: number) => string;
    disabled?: boolean;
    className?: string;
}) {
    const current = typeof value === "number" ? value : null;
    const index = Math.max(0, marks.indexOf(current));
    const at = (stop: number) => (marks.length > 1 ? stop / (marks.length - 1) : 0);
    return (
        <div
            className={cn("range", className)}
            data-empty={current === null || undefined}
            data-disabled={disabled || undefined}
            style={{ "--range-fill": at(index) } as CSSProperties}
        >
            <div className="range-control">
                <div className="range-track" aria-hidden="true">
                    <span className="range-fill" />
                </div>
                <input
                    {...control}
                    type="range"
                    min={0}
                    max={marks.length - 1}
                    step={1}
                    value={index}
                    disabled={disabled}
                    aria-valuetext={format(current)}
                    onChange={(event) => onChange(marks[Number(event.target.value)] ?? null)}
                    className="range-input"
                />
            </div>
            <div aria-hidden="true" className="range-stops font-mono text-label-12 tabular-nums">
                {marks.map((mark, stop) => (
                    <span
                        key={mark ?? "none"}
                        data-reached={stop <= index || undefined}
                        data-current={stop === index || undefined}
                        style={{ "--at": at(stop) } as CSSProperties}
                        className="range-stop"
                    >
                        {mark === null ? "None" : tick(mark)}
                    </span>
                ))}
            </div>
        </div>
    );
}
