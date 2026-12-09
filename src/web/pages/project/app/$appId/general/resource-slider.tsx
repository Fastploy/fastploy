import type { ComponentProps } from "react";
import { cn } from "@/web/lib/utils/utils";

/** What FormControl hands its child. */
type ControlProps = Pick<ComponentProps<"input">, "id" | "aria-describedby" | "aria-invalid">;

/**
 * A native range over a list of stops, so it snaps to them and works with the keyboard. Each stop keeps its
 * own value; the slider only moves between them.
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
    return (
        <div className={cn("space-y-1", className)}>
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
                className="block h-5 w-full cursor-pointer accent-foreground disabled:cursor-not-allowed disabled:opacity-50"
            />
            <div aria-hidden="true" className="flex justify-between font-mono text-label-12 tabular-nums text-tertiary">
                {marks.map((mark) => (
                    <span key={mark ?? "none"} className={cn(mark === current && "text-foreground")}>
                        {mark === null ? "None" : tick(mark)}
                    </span>
                ))}
            </div>
        </div>
    );
}
