import {
    IconAlertCircleFilled,
    IconCircleCheckFilled,
    IconCircleDotFilled,
    IconPlayerStopFilled,
} from "@tabler/icons-react";
import type { ReactNode } from "react";
import { Loader } from "@/web/components/ui/loader";
import { StatusBadge, type StatusBadgeTone } from "@/web/components/ui/status-badge";
import { cn } from "@/web/lib/utils/utils";
import type { AppState, DeploymentState } from "./reference-data";

type StateLook = { label: string; tone: StatusBadgeTone; busy?: boolean };

/** The words and tones of the status registry for the states shown here. */
const STATES: Record<AppState | DeploymentState, StateLook> = {
    running: { label: "Running", tone: "success" },
    deploying: { label: "Deploying", tone: "info", busy: true },
    failed: { label: "Failed", tone: "destructive" },
    stopped: { label: "Stopped", tone: "neutral" },
    deployed: { label: "Deployed", tone: "success" },
    replaced: { label: "Replaced", tone: "neutral" },
    cancelled: { label: "Cancelled", tone: "neutral" },
    queued: { label: "Queued", tone: "info", busy: true },
};

const ICONS: Partial<Record<StatusBadgeTone, ReactNode>> = {
    success: <IconCircleCheckFilled aria-hidden />,
    destructive: <IconAlertCircleFilled aria-hidden />,
    neutral: <IconCircleDotFilled aria-hidden />,
};

/** One status chip: the word, its tone and an icon, never colour alone. */
export function StateChip({ state, className }: { state: AppState | DeploymentState; className?: string }) {
    const look = STATES[state];
    return (
        <StatusBadge
            tone={look.tone}
            busy={look.busy}
            icon={look.busy ? undefined : ICONS[look.tone]}
            className={className}
        >
            {look.label}
        </StatusBadge>
    );
}

const DOT: Record<AppState, string> = {
    running: "bg-success",
    deploying: "bg-info",
    failed: "bg-danger",
    stopped: "bg-muted-foreground",
};

/** A live state beside a name: a dot and the word, as AppStatusIndicator draws it. */
export function StateDot({ state, withLabel = true }: { state: AppState; withLabel?: boolean }) {
    return (
        <span className="inline-flex items-center gap-2 text-label-13 text-muted-foreground">
            <span aria-hidden className={cn("size-2 shrink-0 rounded-full", DOT[state])} />
            {withLabel ? STATES[state].label : <span className="sr-only">{STATES[state].label}</span>}
        </span>
    );
}

const CELL: Record<AppState, string> = {
    running: "bg-success/70",
    deploying: "bg-info/70",
    failed: "bg-danger",
    stopped: "bg-surface-active",
};

const CELL_MARK: Partial<Record<AppState, ReactNode>> = {
    failed: <IconAlertCircleFilled className="size-3 text-background" aria-hidden />,
    deploying: <Loader className="size-3 text-background" />,
    stopped: <IconPlayerStopFilled className="size-3 text-muted-foreground" aria-hidden />,
};

/** One App in the fleet strip: a cell in its state's colour, with a mark for anything but running. */
export function FleetCell({ name, state }: { name: string; state: AppState }) {
    return (
        <span
            role="img"
            aria-label={`${name}, ${STATES[state].label}`}
            title={`${name} · ${STATES[state].label}`}
            className={cn("flex size-5 items-center justify-center rounded-chip", CELL[state])}
        >
            {CELL_MARK[state]}
        </span>
    );
}

/** A usage bar with its figure: amber from 70 %, red from 90 %. */
export function Meter({ label, value }: { label: string; value: number }) {
    const tone = value >= 90 ? "bg-danger" : value >= 70 ? "bg-warning" : "bg-foreground/60";
    return (
        <div className="flex items-center gap-2" title={`${label} ${value}%`}>
            <span className="w-8 shrink-0 text-label-12 text-muted-foreground">{label}</span>
            <span className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-surface-active">
                <span className={cn("block h-full rounded-full", tone)} style={{ width: `${value}%` }} />
            </span>
            <span className="w-8 shrink-0 text-right font-mono text-label-12 tabular-nums text-muted-foreground">
                {value}%
            </span>
        </div>
    );
}

/** A section's heading row: its title, a fact beside it and, at the end, one link or action. */
export function SectionHeading({ title, fact, action }: { title: string; fact?: ReactNode; action?: ReactNode }) {
    return (
        <div className="flex min-h-8 items-center gap-3">
            <h2 className="text-heading-16">{title}</h2>
            {fact && <span className="text-copy-13 text-muted-foreground">{fact}</span>}
            {action && <div className="ml-auto flex items-center gap-2">{action}</div>}
        </div>
    );
}

export function Mono({ children, className }: { children: ReactNode; className?: string }) {
    return <span className={cn("font-mono text-label-12 text-muted-foreground", className)}>{children}</span>;
}
