import { cn } from "@/web/lib/utils/utils";
import { SPARK_HEIGHT, SPARK_WIDTH, sparkPath } from "./spark.utils";

/** A small line of a measure over the range, in quiet ink, amber or red when its value is past a level. */
export function Spark({
    values,
    max,
    fit = false,
    tone,
    label,
}: {
    values: number[];
    max?: number;
    fit?: boolean;
    tone?: "warn" | "danger";
    label: string;
}) {
    return (
        <svg
            className={cn("spark", tone)}
            viewBox={`0 0 ${SPARK_WIDTH} ${SPARK_HEIGHT}`}
            preserveAspectRatio="none"
            role="img"
            aria-label={label}
        >
            <path className="line" d={sparkPath(values, max, fit)} />
        </svg>
    );
}
