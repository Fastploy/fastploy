import { cn } from "@/web/lib/utils/utils";
import { SPARK_HEIGHT, SPARK_WIDTH, sparkPath } from "./spark.utils";

/**
 * A small line of a measure over the range, in quiet ink, amber or red when its value is past a level; `area` washes
 * the space under it, as a Replica card draws its CPU.
 */
export function Spark({
    values,
    max,
    fit = false,
    tone,
    area = false,
    label,
}: {
    values: number[];
    max?: number;
    fit?: boolean;
    tone?: "warn" | "danger";
    area?: boolean;
    label: string;
}) {
    const line = sparkPath(values, max, fit);
    return (
        <svg
            className={cn("spark", tone)}
            viewBox={`0 0 ${SPARK_WIDTH} ${SPARK_HEIGHT}`}
            preserveAspectRatio="none"
            role="img"
            aria-label={label}
        >
            {area && values.length > 1 && (
                <path className="area" d={`${line}L${SPARK_WIDTH},${SPARK_HEIGHT}L0,${SPARK_HEIGHT}Z`} />
            )}
            <path className={cn("line", values.length === 1 && "first")} d={line} />
        </svg>
    );
}
