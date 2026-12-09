import { Progress } from "@/web/components/ui/progress";
import { usageTone } from "@/web/lib/utils/usage-tone.utils";

type Thresholds = { warn: number; critical: number };

/** Amber from 70 % and red from 90 %, unless the resource has its own, as a disk does. */
const DEFAULT_THRESHOLDS: Thresholds = { warn: 70, critical: 90 };

/**
 * One resource's use on one line: its label, a thin bar and the figure. The bar stays quiet while there is room and
 * turns amber, then red, as it fills; a figure that is not known yet reads "—".
 */
function UsageMeter({
    label,
    percent,
    thresholds = DEFAULT_THRESHOLDS,
}: {
    label: string;
    percent?: number;
    thresholds?: Thresholds;
}) {
    const tone = percent === undefined ? "neutral" : usageTone(percent, thresholds);
    const figure = percent === undefined ? "—" : `${Math.round(percent)}%`;
    return (
        <div className="flex items-center gap-2">
            <span className="w-12 shrink-0 text-label-12 text-muted-foreground">{label}</span>
            <Progress
                className="h-1 min-w-0 flex-1 bg-surface-active"
                aria-label={label}
                value={percent === undefined ? 0 : Math.min(100, percent)}
                tone={tone === "success" ? "neutral" : tone}
            />
            <span className="w-10 shrink-0 text-right font-mono text-label-12 tabular-nums text-muted-foreground">
                {figure}
            </span>
        </div>
    );
}

export function ServerUsageMeters({
    usage,
    diskThresholds,
}: {
    usage: { cpuPercent?: number; ramPercent?: number; diskPercent?: number };
    diskThresholds?: Thresholds;
}) {
    return (
        <div className="space-y-2">
            <UsageMeter label="CPU" percent={usage.cpuPercent} />
            <UsageMeter label="Memory" percent={usage.ramPercent} />
            <UsageMeter label="Disk" percent={usage.diskPercent} thresholds={diskThresholds} />
        </div>
    );
}
