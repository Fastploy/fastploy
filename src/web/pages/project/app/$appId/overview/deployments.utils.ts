import { formatClock, formatDuration } from "@/shared/format/date";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { AppBuildMethod } from "@/shared/model/app-source-info.model";
import {
    type DeploymentInfoModel,
    type DeploymentStatus,
    type DeploymentTrigger,
    rollbackBlocker,
} from "@/shared/model/deployment-info.model";
import { describeStatus } from "@/shared/status/registry";
import { imageDeploymentSource } from "@/shared/utils/image-reference.utils";
import { imageReferenceLabel, shortImageLabel } from "@/web/lib/utils/app-source.utils";
import { queuedStep } from "@/web/pages/deployments/deployment-history.utils";

/** A Build this long without finishing is worth a look. */
const QUIET_BUILD_MINUTES = 10;
export const ACTIVE = new Set<DeploymentStatus>(["BUILDING", "DEPLOYING", "PENDING"]);
/** Its rollout ended, and what runs since says its last step: stopped, or held stopped by work on its Volume. */
const HELD = new Set<DeploymentStatus>(["SHUTDOWN", "SHUTTING_DOWN", "UPGRADING", "RESTORING", "MOVING"]);
const FINISHED = new Set<DeploymentStatus>(["DEPLOYED", ...HELD]);

type StepState = "done" | "current" | "failed" | "cancelled" | "todo";
export type DeployStep = {
    id: string;
    label: string;
    state: StepState;
    detail?: string;
    /** What the current step still does, in a sentence. */
    note?: string;
    /** The line after this step shows progress past it. */
    passed: boolean;
};

/**
 * Queued (or where its image copy is), Build (Reuse image when an earlier build's image runs), Deploy, Live: where
 * this deploy is, with the times we know. The version of a stopped App ends at Stopped, never Live. `deployNote` is
 * what its rollout still does, said on the Deploy step while it is current (`confirmingNote`).
 */
export function getDeploySteps(
    item: DeploymentInfoModel,
    withBuild: boolean,
    elapsed?: number,
    deployNote?: string,
): DeployStep[] {
    const stopped = HELD.has(item.status);
    const steps = [
        { id: "queued", label: queuedStep(item.imageCopy) },
        ...(withBuild ? [{ id: "build", label: item.reusedImage ? "Reuse image" : "Build" }] : []),
        { id: "deploy", label: "Deploy" },
        { id: "live", label: stopped ? describeStatus("app", item.status).label : "Live" },
    ];
    const reached: Record<DeploymentStatus, string> = {
        PENDING: "queued",
        BUILDING: "build",
        DEPLOYING: "deploy",
        DEPLOYED: "live",
        SHUTDOWN: "live",
        SHUTTING_DOWN: "live",
        UPGRADING: "live",
        RESTORING: "live",
        MOVING: "live",
        UNKNOWN: "queued",
        // A failed deploy failed at its Build when the Build never finished, otherwise at rollout.
        ERROR: withBuild && !item.reusedImage && item.buildSeconds === undefined ? "build" : "deploy",
        // A cancelled one stopped at its rollout once it had Replicas, otherwise before.
        CANCELLED: item.rolloutId ? "deploy" : "queued",
    };
    const at = steps.findIndex(({ id }) => id === reached[item.status]);
    const finished = FINISHED.has(item.status);
    return steps.map(({ id, label }, index) => {
        const state = stepState(index, at, finished, item.status);
        const note = id === "deploy" && state === "current" ? deployNote : undefined;
        return { id, label, state, detail: stepDetail(id, state, item, elapsed), note, passed: index < at || finished };
    });
}

function stepState(index: number, at: number, finished: boolean, status: DeploymentStatus): StepState {
    if (index < at || (finished && index === at)) return "done";
    if (index !== at) return "todo";
    if (status === "CANCELLED") return "cancelled";
    return status === "ERROR" ? "failed" : "current";
}

function stepDetail(id: string, state: StepState, item: DeploymentInfoModel, elapsed?: number) {
    if (id === "build" && item.buildSeconds !== undefined) return formatDuration(item.buildSeconds);
    if (state === "current" && elapsed !== undefined) return formatClock(phaseElapsed(id, item, elapsed));
    if (state === "failed") return "Failed";
    if (state === "cancelled") return "Cancelled";
    return undefined;
}

/**
 * Each step's clock starts when that step did. Until its rollout opens, a built deploy is listed
 * from its Build's start, so its rollout began once the Build finished.
 */
function phaseElapsed(id: string, item: DeploymentInfoModel, elapsed: number) {
    if (id !== "deploy" || item.rolloutId || item.buildSeconds === undefined) return elapsed;
    return Math.max(0, elapsed - item.buildSeconds);
}

/**
 * The image an image Deployment ran, as the App's header names it, else the commit's first line, else what started it,
 * such as "Push to main", else what the App runs. An image service of a Stack carries the Stack's commit too, which says nothing about the image it ran.
 */
export function deploymentTitle(
    item: DeploymentInfoModel,
    app: Pick<AppExtendedModel, "sourceType" | "containerImageSource"> & { gitBranch?: string | null },
) {
    if (item.image) return shortImageLabel(item.image);
    const firstLine = item.gitCommitMessage?.split("\n")[0];
    if (firstLine) return firstLine;
    if (app.sourceType !== "CONTAINER") return deploymentOrigin({ trigger: item.trigger }, app.gitBranch) ?? "Deploy";
    return app.containerImageSource ? shortImageLabel(app.containerImageSource) : "Container image";
}

/** What tells deploys apart next to the title: the short digest an image ran, or the short commit a build used. */
export function deploymentSourceId(item: Pick<DeploymentInfoModel, "image" | "imageDigest" | "gitCommit">) {
    if (item.image) return imageDeploymentSource(item.image, item.imageDigest).digest;
    return item.gitCommit?.slice(0, 7);
}

/**
 * How a Deployment's image was built, named as a build so that beside the trigger it does not read as what started
 * the Deployment. Language detection is an Automatic build too.
 */
export const BUILD_METHOD_IN_ROW: Record<AppBuildMethod, string> = {
    AUTOMATIC: "Automatic build",
    DOCKERFILE: "Dockerfile build",
    RAILPACK: "Automatic build",
};

/**
 * What rolling back to a Deployment brings back, in one sentence: which Deployment, by when it ran, and its image or
 * commit, settings and variables.
 */
export function rollbackPrompt(
    item: Pick<DeploymentInfoModel, "image" | "vault" | "gitCommit" | "gitCommitMessage">,
    when: string,
    replacesInProgress = false,
) {
    const vault = item.vault ? ` and Zeeli Vault version ${item.vault.version}` : "";
    const deployment = `the Deployment of ${when}`;
    // The server supersedes every open request older than the new one, so a rollback ends the one on its way.
    const replaces = replacesInProgress ? " It replaces the Deployment in progress, which stops." : "";
    if (item.image)
        return {
            title: `Roll back to ${imageReferenceLabel(item.image)}?`,
            description: `It deploys ${deployment} again: this image with the settings and variables it ran with${vault}.${replaces}`,
        };
    const commit = item.gitCommit?.slice(0, 7);
    if (!commit)
        return {
            title: `Roll back to ${deployment}?`,
            description: `It deploys it again with the settings and variables it ran with${vault}.${replaces}`,
        };
    const message = item.gitCommitMessage?.split("\n")[0];
    return {
        title: `Roll back to ${commit}?`,
        description: `It deploys ${deployment} again: commit ${commit}${message ? ` (${message})` : ""} with the settings and variables it ran with${vault}, rebuilding only if its image is gone.${replaces}`,
    };
}

const ROLLBACK_BLOCKED: Record<NonNullable<ReturnType<typeof rollbackBlocker>>, string> = {
    current: "This is the App's current Deployment.",
    "in-progress": "It is still deploying, so it has no image to go back to yet.",
    "no-image": "It never ran, so it has no image to go back to.",
};

/** Why this Deployment of the history can't be rolled back to, in words, or undefined when it can. */
export function rollbackUnavailable(item: DeploymentInfoModel, history: DeploymentInfoModel[]) {
    const blocker = rollbackBlocker(item, history);
    return blocker && ROLLBACK_BLOCKED[blocker];
}

/**
 * A row's duration: the running clock while a deploy is active, else how long its Build took, or nothing for a
 * Deployment that built nothing.
 */
export function deploymentTiming(item: DeploymentInfoModel, active: boolean, elapsed?: number) {
    if (active) return elapsed === undefined ? "" : formatClock(elapsed);
    return item.buildSeconds === undefined ? "" : formatDuration(item.buildSeconds);
}

export function findQuietBuild(deployments: DeploymentInfoModel[] | undefined, now = Date.now()) {
    return deployments?.find(
        (item) => isStoppableBuild(item) && now - new Date(item.createdAt).getTime() > QUIET_BUILD_MINUTES * 60_000,
    );
}

export const isStoppableBuild = (item: DeploymentInfoModel) => item.status === "BUILDING" && Boolean(item.buildJobName);

/** What cancelling does, in one sentence: a rollout under way goes back, anything earlier never runs. */
export function cancelPrompt(status: string) {
    return {
        title: "Cancel this deployment?",
        description:
            status === "DEPLOYING"
                ? "Its deployment stops and the previous version runs again."
                : "It stops before it deploys. The previous version keeps running.",
        okButton: "Cancel deployment",
        cancelButton: "Keep deploying",
        destructive: true,
    };
}

const TRIGGER_WORDS: Record<DeploymentTrigger, string> = {
    deploy: "Deploy",
    redeploy: "Redeploy",
    rollback: "Rollback",
    cancel: "Rollback after cancel",
    push: "Push",
    file: "fastploy.yaml apply",
    cli: "CLI deploy",
    api: "API deploy",
    "deploy-hook": "Deploy hook",
    vault: "Zeeli Vault change",
    settings: "Settings change",
};

/**
 * What started a Deployment and who, such as "Redeploy by Alex" or "Push to main by alex": nouns, so the line reads
 * right while the Deployment runs as well as after it ended.
 */
export function deploymentOrigin(
    item: Pick<DeploymentInfoModel, "trigger" | "triggeredBy">,
    gitBranch?: string | null,
) {
    if (!item.trigger) return undefined;
    const what = item.trigger === "push" && gitBranch ? `Push to ${gitBranch}` : TRIGGER_WORDS[item.trigger];
    return item.triggeredBy ? `${what} by ${item.triggeredBy}` : what;
}

/** Who started a Deployment, short enough for a row: an email's name part, a name as it is. */
export function shortActor(triggeredBy: string | undefined) {
    return triggeredBy?.match(/^([^\s@]+)@[^\s@]+$/)?.[1] ?? triggeredBy;
}

/**
 * The live status is pushed the moment a Replica changes; the history is polled. The deploy the
 * live status names takes its status from there, so the list never says Deploying after the App
 * has failed.
 */
export function withLiveStatus(
    deployments: DeploymentInfoModel[] | undefined,
    live: { deploymentId?: string; deploymentStatus: DeploymentStatus } | undefined,
): DeploymentInfoModel[] | undefined {
    if (!deployments || !live?.deploymentId || live.deploymentStatus === "UNKNOWN") return deployments;
    return deployments.map((item) =>
        item.deploymentId === live.deploymentId ? { ...item, status: live.deploymentStatus } : item,
    );
}

/** A deploy that started moments ago may not be listed yet; it is shown pending until it is. */
export function withLinkedDeployment(
    deployments: DeploymentInfoModel[] | undefined,
    linkedId: string | null,
    linkedAt: Date,
): DeploymentInfoModel[] | undefined {
    if (!deployments || !linkedId || deployments.some(({ deploymentId }) => deploymentId === linkedId)) {
        return deployments;
    }
    return [{ deploymentId: linkedId, createdAt: linkedAt, status: "PENDING" }, ...deployments];
}
