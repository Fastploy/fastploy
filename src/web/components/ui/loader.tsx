import { cn } from "@/web/lib/utils/utils";

type LoaderProps = {
    /** 12px inside chips and small text, 14px by default, 28px for a page or a panel that is waiting. */
    size?: "sm" | "default" | "lg";
    /** Warn while work runs (deploying, building, backing up), accent while connecting or setting up, ink when neutral. */
    tone?: "warn" | "accent" | "ink";
    /** What is in progress, for screen readers; omit it when a word beside the loader already says so. */
    label?: string;
    className?: string;
};

/**
 * The one sign that work is in progress (the design's `.loader`): the Fastploy chevron with a stroke running along it
 * while the bar under it breathes, so it reads as "going up". Under reduced motion the run slows and the bar stops.
 */
function Loader({ size = "default", tone = "warn", label, className }: LoaderProps) {
    const classes = cn("loader", size !== "default" && size, tone !== "warn" && tone, className);
    const mark = (
        <svg viewBox="0 0 24 24" aria-hidden="true">
            <path className="l-track" d="M5.5 13.5l6.5 -6.5l6.5 6.5" />
            <path className="l-run" pathLength={100} d="M5.5 13.5l6.5 -6.5l6.5 6.5" />
            <path className="l-bar" d="M8 18.5h8" />
        </svg>
    );
    if (!label)
        return (
            <span aria-hidden="true" className={classes}>
                {mark}
            </span>
        );
    return (
        <span role="status" aria-label={label} className={classes}>
            {mark}
        </span>
    );
}

export { Loader };
