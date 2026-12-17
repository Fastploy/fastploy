import { IconCheck, IconChevronDown, IconFileTextFilled, IconSearchFilled } from "@tabler/icons-react";
import { useState } from "react";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Button } from "@/web/components/ui/button";
import { SegmentedControl, SegmentedControlItem } from "@/web/components/ui/segmented-control";
import { cn } from "@/web/lib/utils/utils";
import { DEPLOYMENTS, type DeploymentRow } from "./reference-data";
import { Mono, StateChip } from "./reference-parts";
import { ReferenceShell } from "./reference-shell";

const STEPS = ["Queued", "Build", "Deploy", "Live"] as const;

/** Where a deploy under way is: the steps it passed, the one it is in with its clock, the ones to come. */
function Steps({ at, clock }: { at: number; clock: string }) {
    return (
        <ol className="flex flex-wrap items-center gap-x-3 gap-y-1 text-label-12">
            {STEPS.map((step, index) => (
                <li
                    key={step}
                    className={cn(
                        "flex items-center gap-1",
                        index < at && "text-muted-foreground",
                        index === at && "text-info",
                        index > at && "text-tertiary",
                    )}
                >
                    {index < at && <IconCheck className="size-3" aria-hidden />}
                    {step}
                    {index === at && <span className="font-mono tabular-nums">{clock}</span>}
                </li>
            ))}
        </ol>
    );
}

function Filters() {
    const [status, setStatus] = useState("all");
    return (
        <div className="flex flex-col gap-3 md:flex-row md:items-center">
            <label className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-field border bg-surface-input px-3 text-copy-13 text-muted-foreground md:max-w-80">
                <IconSearchFilled className="size-4 shrink-0" aria-hidden />
                <span className="sr-only">Filter</span>
                <input
                    className="min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground"
                    placeholder="App, commit or message"
                />
            </label>
            <div className="flex flex-wrap items-center gap-2">
                {["All Projects", "All Environments"].map((label) => (
                    <button
                        key={label}
                        type="button"
                        className="flex h-8 items-center gap-2 rounded-control border px-3 pointer-coarse:h-11 text-label-13 text-foreground hover:bg-surface-hover focus-visible:focus-ring"
                    >
                        {label} <IconChevronDown className="size-3 text-muted-foreground" aria-hidden />
                    </button>
                ))}
                <SegmentedControl value={status} onValueChange={setStatus} aria-label="Status">
                    <SegmentedControlItem value="all">All</SegmentedControlItem>
                    <SegmentedControlItem value="active">In progress</SegmentedControlItem>
                    <SegmentedControlItem value="failed">Failed</SegmentedControlItem>
                </SegmentedControl>
            </div>
        </div>
    );
}

function Failure({ deployment }: { deployment: DeploymentRow }) {
    if (!deployment.failure) return null;
    return (
        <div className="mt-3 flex flex-col gap-3 rounded-md border border-danger/30 bg-danger/5 px-3 py-3 md:flex-row md:items-center">
            <p className="min-w-0 flex-1 text-copy-13 text-foreground">
                <span className="text-danger">Stopped at {deployment.failure.step}.</span> {deployment.failure.reason}{" "}
                The previous version keeps running.
            </p>
            <div className="flex shrink-0 gap-2">
                <Button size="sm" variant="outline">
                    <IconFileTextFilled /> Logs
                </Button>
                <Button size="sm" variant="secondary">
                    Add variable
                </Button>
            </div>
        </div>
    );
}

function Row({ deployment }: { deployment: DeploymentRow }) {
    return (
        <li className="relative px-4 py-3 transition-colors duration-fast hover:bg-surface-hover">
            <div className="flex flex-col gap-2 md:flex-row md:items-start md:gap-4">
                <StateChip state={deployment.state} className="self-start justify-center md:w-24" />
                <div className="min-w-0 flex-1 space-y-1">
                    <p className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-label-14">
                        <span className="text-foreground">{deployment.app}</span>
                        <span className="text-copy-13 text-muted-foreground">
                            {deployment.project} · {deployment.environment}
                        </span>
                    </p>
                    <p className="flex min-w-0 items-center gap-2 text-copy-13 text-foreground">
                        <ProductIcon.commit className="size-4 shrink-0 text-tertiary" aria-hidden />
                        <span className="truncate">{deployment.title}</span>
                        <Mono className="shrink-0">{deployment.source}</Mono>
                    </p>
                    <p className="text-copy-13 text-muted-foreground">{deployment.trigger}</p>
                    {deployment.state === "deploying" && <Steps at={2} clock={deployment.duration ?? ""} />}
                </div>
                <div className="flex shrink-0 gap-3 text-copy-13 tabular-nums text-muted-foreground md:flex-col md:items-end md:gap-1">
                    <span title={`24 Nov 2026, ${deployment.started}`}>{deployment.ago}</span>
                    {deployment.state !== "deploying" && deployment.duration && <span>{deployment.duration}</span>}
                </div>
            </div>
            <Failure deployment={deployment} />
        </li>
    );
}

/** Reference screen 4, Deployments: one list for the whole Organization, grouped by day, filterable. */
export function DeploymentsScreen() {
    const days = ["Today", "Yesterday"] as const;
    return (
        <ReferenceShell active="Deployments" crumbs={[{ label: "Deployments" }]}>
            <div className="flex flex-col gap-section-gap">
                <div className="space-y-1">
                    <h1 className="text-heading-20">Deployments</h1>
                    <p className="text-copy-13 text-muted-foreground">
                        1 deploying now · 1 failed in the last 24 hours, its previous version still running
                    </p>
                </div>
                <Filters />
                {days.map((day) => (
                    <section key={day} aria-label={day} className="space-y-2">
                        <h2 className="text-heading-14 text-muted-foreground">{day}</h2>
                        <ul className="divide-y overflow-hidden rounded-lg border">
                            {DEPLOYMENTS.filter((deployment) => deployment.day === day).map((deployment) => (
                                <Row key={deployment.id} deployment={deployment} />
                            ))}
                        </ul>
                    </section>
                ))}
            </div>
        </ReferenceShell>
    );
}
