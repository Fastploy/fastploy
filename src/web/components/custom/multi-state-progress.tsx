import { cn } from "@/web/lib/utils/utils";

type SegmentTone = "success" | "info" | "warning" | "danger" | "neutral";

interface MultiStateProgressProps {
    segments: {
        value: number;
        tone: SegmentTone;
    }[];
    className?: string;
}

const toneClasses: Record<SegmentTone, string> = {
    success: "bg-success",
    info: "bg-info",
    warning: "bg-warning",
    danger: "bg-danger",
    neutral: "bg-muted-foreground/50",
};

export function MultiStateProgress({ segments, className }: MultiStateProgressProps) {
    return (
        <div className={cn("relative flex h-1.5 w-full gap-px overflow-hidden rounded-full bg-accent", className)}>
            {segments.map((segment) => (
                <div
                    key={`${segment.tone}-${segment.value}`}
                    className={cn("h-full transition-all", toneClasses[segment.tone])}
                    style={{ width: `${segment.value}%` }}
                />
            ))}
        </div>
    );
}
