import type { ImageCopy } from "@/shared/model/deployment-info.model";

/** The ways a person starts a Deployment themselves: the dashboard, the CLI and the REST API. */
const PERSON_TRIGGERS = new Set(["deploy", "redeploy", "cli", "api"]);

/**
 * Whether someone asked for this rebuild: Rebuild and deploy in the dashboard, or `forceRebuild` in the REST API.
 * Deploy hooks and image deploys set the flag on every Deployment they start.
 */
export function isRequestedRebuild(entry: {
    forceBuild: boolean;
    image: string | null;
    trigger: string;
    triggeredBy: string | null;
}) {
    return entry.forceBuild && !entry.image && entry.triggeredBy !== null && PERSON_TRIGGERS.has(entry.trigger);
}

/** The steps a Deployment passes, in order; a Deployment under way is at one of the first three. */
const DEPLOY_STEPS = ["Queued", "Build", "Deploy", "Live"] as const;
const IMAGE_COPY_STEPS: Record<ImageCopy, string> = {
    WAITING_FOR_STORAGE: "Waiting for image storage",
    COPYING: "Copying image",
};

/** A database's Deployment waits for its image's copy into the Compute's registry where others wait in the queue. */
export function queuedStep(imageCopy?: ImageCopy | null) {
    return imageCopy ? IMAGE_COPY_STEPS[imageCopy] : DEPLOY_STEPS[0];
}

export function deploySteps(imageCopy?: ImageCopy | null): string[] {
    return [queuedStep(imageCopy), ...DEPLOY_STEPS.slice(1)];
}

const STEP_OF: Record<string, number> = { PENDING: 0, BUILDING: 1, DEPLOYING: 2 };

/** The step a Deployment under way is at, or undefined once it ended. */
export function deployStep(status: string): number | undefined {
    return STEP_OF[status];
}

const STAGE_WORDS: Record<string, string> = {
    BUILD: "Build",
    IMAGE: "Pull",
    PREDEPLOY: "Pre-deploy",
    ROLLOUT: "Deploy",
    CONFIG: "Setup",
};

/** Where a failed Deployment stopped, as its row says it: "Stopped at Build." */
export function stoppedAt(stage: string | null) {
    const words = stage ? STAGE_WORDS[stage] : undefined;
    return words ? `Stopped at ${words}.` : "Failed.";
}

const DAY_MS = 24 * 60 * 60_000;

/** "Today", "Yesterday", or the day's date, in the time zone `formatDate` writes dates in. */
export function dayLabel(date: Date, now: Date, formatDate: (date: Date) => string) {
    const day = formatDate(date);
    if (day === formatDate(now)) return "Today";
    return day === formatDate(new Date(now.getTime() - DAY_MS)) ? "Yesterday" : day;
}

/** Rows in their order, gathered under each day's label. */
export function groupByDay<T extends { createdAt: Date }>(rows: T[], label: (date: Date) => string) {
    const groups: { day: string; rows: T[] }[] = [];
    for (const row of rows) {
        const day = label(new Date(row.createdAt));
        const last = groups.at(-1);
        if (last?.day === day) last.rows.push(row);
        else groups.push({ day, rows: [row] });
    }
    return groups;
}

type Summary = { active: number; failedLastDay: number; failedLastDayStillRunning: number };

/**
 * The failures half of the line under the title: "1 failed in the last 24 hours, its App still has a Live Deployment".
 * The count behind the second half is of failed Deployments whose App has some Live Deployment, so it says no more.
 */
export function failureLine({ failedLastDay, failedLastDayStillRunning }: Summary) {
    return failedLastDay === 0
        ? "No failures in the last 24 hours"
        : `${failedLastDay} failed in the last 24 hours${stillLive(failedLastDay, failedLastDayStillRunning)}`;
}

function stillLive(failed: number, live: number) {
    if (live === 0) return "";
    if (live === failed)
        return failed === 1 ? ", its App still has a Live Deployment" : ", their Apps still have a Live Deployment";
    return `, ${live} of them on an App that still has a Live Deployment`;
}
