import type { DeploymentPage } from "@/shared/contracts/app/deployments";
import { formatClock, formatDuration } from "@/shared/format/date";
import { splitDetail } from "@/shared/model/alert.model";
import type { DeploymentInfoModel } from "@/shared/model/deployment-info.model";
import type { ParsedAppLogLine } from "@/shared/utils/app-log.utils";
import {
    ACTIVE,
    type DeployStep,
    rollbackUnavailable,
} from "@/web/pages/project/app/$appId/overview/deployments.utils";

type Times = DeploymentPage["times"];
type Replicas = DeploymentPage["replicas"];

/** A step of the page's strip, with the line under its name. */
export type PageStep = DeployStep & { sub: string };

const secondsBetween = (from: Date, to: Date) =>
    Math.max(0, (new Date(to).getTime() - new Date(from).getTime()) / 1000);

/** How many of its Replicas are ready, of how many it runs, on every Server together. */
function replicaCount(replicas: Replicas) {
    return replicas.reduce((sum, server) => ({ ready: sum.ready + server.ready, total: sum.total + server.replicas }), {
        ready: 0,
        total: 0,
    });
}

/** "2 of 3 Replicas", or nothing before the rollout started any. */
export function replicasLine(replicas: Replicas) {
    const { ready, total } = replicaCount(replicas);
    return total > 0 ? `${ready} of ${total} Replicas` : undefined;
}

/** How long a finished step took, from the times its Deployment kept; undefined where one is missing. */
function finishedIn(id: string, times: Times) {
    const started = times.buildStartedAt ?? times.rolloutStartedAt;
    if (id === "queued" && started) return formatDuration(secondsBetween(times.requestedAt, started));
    if (id === "deploy" && times.rolloutStartedAt && times.liveAt)
        return formatDuration(secondsBetween(times.rolloutStartedAt, times.liveAt));
    return undefined;
}

/**
 * The line under each step: how long a finished one took and when it went live, the rollout's Replicas or the clock
 * of the one under way, "Failed" or "Cancelled" where it stopped, and what the rest still waits for or never ran.
 */
export function pageSteps(
    steps: DeployStep[],
    {
        times,
        replicas,
        ended,
        timeOfDay,
    }: { times: Times; replicas: Replicas; ended: boolean; timeOfDay: (at: Date) => string },
): PageStep[] {
    return steps.map((step) => {
        if (step.state === "todo") return { ...step, sub: ended ? "Not run" : "Waiting" };
        if (step.state === "current" && step.id === "deploy") {
            const rolling = replicasLine(replicas);
            if (rolling) return { ...step, sub: rolling };
        }
        if (step.state === "done" && step.id === "live" && times.liveAt)
            return { ...step, sub: timeOfDay(times.liveAt) };
        const sub = (step.state === "done" ? finishedIn(step.id, times) : undefined) ?? step.detail ?? "";
        return { ...step, sub };
    });
}

type Tone = "warn" | "danger" | "ok" | "muted";

/**
 * The state beside the App's name: where a Deployment under way is with its clock, the step a failed one stopped at,
 * Live for the one serving, else its word.
 */
export function deploymentState(
    item: Pick<DeploymentInfoModel, "status">,
    { steps, replicas, elapsed, label }: { steps: DeployStep[]; replicas: Replicas; elapsed?: number; label: string },
): { tone: Tone; text: string } {
    if (ACTIVE.has(item.status)) {
        const rolling = item.status === "DEPLOYING" ? replicasLine(replicas) : undefined;
        const clock = elapsed === undefined ? undefined : formatClock(elapsed);
        return { tone: "warn", text: [label, rolling, clock].filter(Boolean).join(" · ") };
    }
    if (item.status === "ERROR") {
        const at = steps.find(({ state }) => state === "failed")?.label;
        return { tone: "danger", text: at ? `Failed in ${at}` : "Failed" };
    }
    if (item.status === "DEPLOYED") return { tone: "ok", text: "Live" };
    return { tone: "muted", text: label };
}

/** Seconds from the request until it went live, or undefined for one that never did. */
export function tookSeconds(times: Times) {
    return times.liveAt ? secondsBetween(times.requestedAt, times.liveAt) : undefined;
}

/** A failed Deployment's reason in one line, saying whether an earlier one still serves, and what the Compute said. */
export function failureSummary(item: Pick<DeploymentInfoModel, "status" | "errorMessage">, stillServing: boolean) {
    if (item.status !== "ERROR") return undefined;
    const { summary, technical } = splitDetail(item.errorMessage ?? "");
    const reason = summary.replace(/\.$/, "") || "It failed";
    return { what: stillServing ? `${reason} · still serving the previous Deployment` : reason, technical };
}

/** The lines that hold a search, in any case; all of them without one. */
export function searchLog<Line extends Pick<ParsedAppLogLine, "message">>(lines: Line[], search: string) {
    const query = search.trim().toLocaleLowerCase();
    if (!query) return lines;
    return lines.filter((line) => line.message.toLocaleLowerCase().includes(query));
}

/** The whole log as the Compute wrote it, each line with its own timestamp, for a download. */
export function logText(lines: Pick<ParsedAppLogLine, "rawTimestamp" | "message">[]) {
    return lines.map((line) => (line.rawTimestamp ? `${line.rawTimestamp} ${line.message}` : line.message)).join("\n");
}

/** What the head offers: cancel one under way, deploy again after a failure, roll the live one back, or bring back one replaced since. */
type HeadActions = "cancel" | "retry" | "live" | "replaced" | "none";

export function headActions(status: DeploymentInfoModel["status"]): HeadActions {
    if (ACTIVE.has(status)) return "cancel";
    if (status === "ERROR" || status === "CANCELLED") return "retry";
    if (status === "DEPLOYED") return "live";
    if (status === "SHUTDOWN" || status === "SHUTTING_DOWN") return "replaced";
    return "none";
}

type Other = NonNullable<DeploymentPage["previous"]>;

/** Rolling back from the head: to which Deployment, its words, and why it can't be when it can't. */
type HeadRollBack = { to: DeploymentInfoModel; label: string; before: boolean; unavailable?: string };

/** A Redeploy is the head's main button after a failure, and beside Roll back for the live one. */
const REDEPLOY_VARIANT: Partial<Record<HeadActions, "default" | "outline">> = { retry: "default", live: "outline" };

/** What Roll back goes back to: from the live one, the one before it, as the history lists it; a replaced one, itself. */
function rollBackTarget(
    item: DeploymentInfoModel,
    actions: HeadActions,
    previous: Other | null,
    history: DeploymentInfoModel[] | undefined,
) {
    if (actions === "replaced") return item;
    if (actions !== "live" || !previous) return undefined;
    return history?.find(({ deploymentId }) => deploymentId === previous.deploymentId);
}

/**
 * The head's buttons for this Deployment: Cancel for one under way; for a failed or replaced one, a link to what
 * serves now; Redeploy for the latest, filled after a failure; and Roll back, for the live one to the one before it
 * and for a replaced one to itself. Cancel and Roll back are for someone who may change the App.
 */
export function headButtons(
    item: DeploymentInfoModel,
    {
        canWrite,
        canRedeploy,
        serving,
        previous,
        history,
    }: {
        canWrite: boolean;
        canRedeploy: boolean;
        serving: Other | null;
        previous: Other | null;
        history: DeploymentInfoModel[] | undefined;
    },
) {
    const actions = headActions(item.status);
    const latest = history?.[0]?.deploymentId === item.deploymentId;
    const answered = actions === "retry" || actions === "replaced";
    const target = canWrite ? rollBackTarget(item, actions, previous, history) : undefined;
    const rollBack: HeadRollBack | undefined = target && {
        to: target,
        label: actions === "live" ? "Roll back" : "Roll back to this",
        before: actions === "live",
        unavailable: history && rollbackUnavailable(target, history),
    };
    const redeploys = canRedeploy && latest && (actions === "retry" || actions === "live");
    return {
        cancel: canWrite && actions === "cancel",
        view:
            answered && serving
                ? { label: actions === "retry" ? "View previous" : "View live", to: serving }
                : undefined,
        redeploy: redeploys ? REDEPLOY_VARIANT[actions] : undefined,
        rollBack,
    };
}

/**
 * The Deployments the Details name beside this one: the one it replaces while it is under way (what serves now, else
 * the one before it), the one it replaced once it ran, and what serves instead of one that failed or was replaced.
 */
export function relatedDeployments(
    status: DeploymentInfoModel["status"],
    { previous, serving }: Pick<DeploymentPage, "previous" | "serving">,
): { replaces?: { word: "Replaces" | "Replaced"; deployment: Other }; serving?: Other } {
    const actions = headActions(status);
    if (actions === "cancel") {
        const replaced = serving ?? previous;
        return { replaces: replaced ? { word: "Replaces", deployment: replaced } : undefined };
    }
    const replaces = previous && actions !== "retry" ? { word: "Replaced" as const, deployment: previous } : undefined;
    return { replaces, serving: actions === "live" ? undefined : (serving ?? undefined) };
}

const BUILD_METHOD_FACT: Record<NonNullable<DeploymentInfoModel["buildMethod"]>, string> = {
    AUTOMATIC: "Automatic",
    DOCKERFILE: "Dockerfile",
    RAILPACK: "Automatic",
};

/** How its image was built, for an App that builds one: language detection is an Automatic build too. */
export function buildMethodFact(item: Pick<DeploymentInfoModel, "buildMethod" | "reusedImage">, builds: boolean) {
    if (!builds) return undefined;
    if (item.reusedImage) return "Reused an earlier image";
    return item.buildMethod ? BUILD_METHOD_FACT[item.buildMethod] : undefined;
}
