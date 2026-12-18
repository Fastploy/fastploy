import { formatPercent } from "@/shared/format/number";
import { cn } from "@/web/lib/utils/utils";
import { toneText } from "./monitoring.utils";

/** A share's thin bar and its number, both amber or red past its level: the tables' one meter. */
export function ShareMeter({ share, tone }: { share: number; tone?: "warn" | "danger" }) {
    return (
        <>
            <span className={cn("meter", tone)}>
                <span style={{ width: `${Math.min(100, share)}%` }} />
            </span>
            <span className={cn("tnum", toneText(tone))}>{formatPercent(share)}</span>
        </>
    );
}
