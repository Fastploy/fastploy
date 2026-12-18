import type { PendingAppChange } from "@/shared/contracts/app/projects";
import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";

export type RunEntry = { appId?: string; name: string; deploymentId?: string; error?: string };
export type Run = { startedAt: number; entries: RunEntry[] };
export type EntryState = "queued" | "active" | "live" | "failed" | "cancelled";

const ACTIVE = new Set(["BUILDING", "DEPLOYING", "PENDING"]);

/** Where one App of a Project deploy stands, matched to the deploy it started rather than an older one. */
export function entryState(entry: RunEntry, run: Run, status?: AppLiveStatusModel): EntryState {
    if (entry.error) return "failed";
    if (!status) return "queued";
    const ours = entry.deploymentId
        ? status.deploymentId === entry.deploymentId
        : // Stack deploys don't hand back ids; a deploy that started with this run is ours.
          !!status.deploymentStartedAt && new Date(status.deploymentStartedAt).getTime() >= run.startedAt - 5000;
    if (!ours) return "queued";
    if (ACTIVE.has(status.deploymentStatus)) return "active";
    if (status.deploymentStatus === "DEPLOYED") return "live";
    if (status.deploymentStatus === "ERROR") return "failed";
    if (status.deploymentStatus === "CANCELLED") return "cancelled";
    return "queued";
}

/** The changes a Deploy starts: those not left out, never one of an App that can't deploy as it is. */
export const deployable = (changes: PendingAppChange[], excluded: ReadonlySet<string>) =>
    changes.filter(({ appId, problem }) => !excluded.has(appId) && !problem);

export const appCount = (count: number) => `${count} ${count === 1 ? "App" : "Apps"}`;

/** Shift+Enter anywhere outside a field or dialog deploys. */
export function isDeployShortcut(event: KeyboardEvent) {
    if (event.key !== "Enter" || !event.shiftKey || event.defaultPrevented) return false;
    const target = event.target instanceof Element ? event.target : null;
    return !target?.closest("input, textarea, select, [contenteditable='true'], [role='dialog']");
}

const ENDED = new Set<EntryState>(["live", "failed", "cancelled"]);

/** How far a run has got, in counts and the pill's words. */
export function runProgress(states: EntryState[]) {
    const total = states.length;
    const count = (wanted: EntryState) => states.filter((state) => state === wanted).length;
    const liveCount = count("live");
    const failedCount = count("failed");
    const finished = states.every((state) => ENDED.has(state));
    const allLive = liveCount === total;
    let label = `Deploying ${appCount(total)} · ${liveCount} of ${total} running`;
    if (allLive) label = `${appCount(total)} running`;
    else if (finished)
        label = [
            [failedCount, "failed"],
            [count("cancelled"), "cancelled"],
            [liveCount, "running"],
        ]
            .filter(([amount]) => amount)
            .map(([amount, word]) => `${amount} ${word}`)
            .join(" · ");
    return { finished, allLive, failed: failedCount > 0, label };
}

/** The deploys of a run someone can still cancel: started with an id and not ended yet. */
export const cancellable = (run: Run, states: EntryState[]) =>
    run.entries.filter(
        (entry, index): entry is Required<Pick<RunEntry, "appId" | "deploymentId">> & RunEntry =>
            !!entry.appId && !!entry.deploymentId && !ENDED.has(states[index]),
    );
