import { Progress } from "@/web/components/ui/progress";
import { usageTextClass, usageTone } from "@/web/lib/utils/usage-tone.utils";
import { cn } from "@/web/lib/utils/utils";

type UsageMeter = {
    label: string;
    used: number;
    capacity: number;
    format: (value: number) => string;
    /** When the meter turns amber and red; CPU and memory use the default 80% and 90%. */
    thresholds?: { warn: number; critical: number };
};

function toPercent(used: number, capacity: number) {
    return capacity > 0 ? (used / capacity) * 100 : 0;
}

/** One meter without its card, for rows that already sit inside a surface. */
export function UsageMeterItem({ meter, className }: { meter: UsageMeter; className?: string }) {
    const percent = toPercent(meter.used, meter.capacity);
    return (
        <div className={cn("min-w-0 space-y-2", className)}>
            <div className="flex items-baseline justify-between gap-3">
                <span className="text-copy-13 text-muted-foreground">{meter.label}</span>
                <span className={cn("text-heading-20 tabular-nums", usageTextClass(percent, meter.thresholds))}>
                    {percent.toFixed(0)}%
                </span>
            </div>
            <Progress value={Math.min(100, percent)} tone={usageTone(percent, meter.thresholds)} />
            <p className="truncate text-copy-13 tabular-nums text-muted-foreground">
                {meter.format(meter.used)} of {meter.format(meter.capacity)}
            </p>
        </div>
    );
}

export function DetailCenterLabel({
    viewBox,
    value,
    label,
    detail,
}: {
    viewBox?: { cx?: number; cy?: number };
    value: string;
    label: string;
    detail: string;
}) {
    if (viewBox?.cx === undefined) return null;
    if (viewBox.cy === undefined) return null;

    return (
        <text x={viewBox.cx} y={viewBox.cy} textAnchor="middle" dominantBaseline="middle">
            <tspan x={viewBox.cx} y={viewBox.cy - 10} className="fill-foreground text-heading-20 tabular-nums">
                {value}
            </tspan>
            <tspan x={viewBox.cx} y={viewBox.cy + 14} className="fill-muted-foreground">
                {label}
            </tspan>
            <tspan x={viewBox.cx} y={viewBox.cy + 30} className="fill-muted-foreground font-mono text-xs">
                {detail}
            </tspan>
        </text>
    );
}
