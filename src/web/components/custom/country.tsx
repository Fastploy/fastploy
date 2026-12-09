import "flag-icons/css/flag-icons.min.css";
import { cn } from "@/web/lib/utils/utils";

/** A country's flag as an SVG image (flag-icons, MIT), never an emoji: not every system draws flag emoji. */
export function CountryFlag({ code, className }: { code: string; className?: string }) {
    return (
        <span
            aria-hidden="true"
            className={cn(
                "fi shrink-0 rounded-xs bg-surface-active shadow-hairline",
                `fi-${code.toLowerCase()}`,
                className,
            )}
        />
    );
}
