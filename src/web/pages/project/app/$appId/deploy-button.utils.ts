import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import {
    changesWhatRuns,
    FAILED_DEPLOY_CHANGE,
    keepsRunningCommit,
    NEW_APP_CHANGE,
} from "@/shared/model/deployment-info.model";
import { isGitSource } from "@/shared/utils/git-source.utils";
import { imageReferenceLabel } from "@/web/lib/utils/app-source.utils";

type DeploySource = Pick<AppExtendedModel, "sourceType" | "gitBranch" | "containerImageSource">;

/**
 * What the deploy button is named for: the App's pending changes, and for an App built from Git the commit it
 * runs and the one its branch points at, when GitHub says.
 */
type DeployState = { changes: string[]; runningCommit?: string; branchHead?: string };

const short = (commit: string) => commit.slice(0, 7);

/**
 * The App's deploy button, named for what it does: a first Deploy, also while every deploy so far failed, Deploy
 * changes when settings changed since the running Deployment, Deploy latest commit when the branch of an App built from Git has a newer commit than the one
 * it runs, else Redeploy, which runs the same again. `state` is undefined while it loads; without a branch head the
 * button of an App built from Git offers its branch's latest commit.
 */
export function deployButton(app: DeploySource, hasDeployment: boolean, state?: DeployState) {
    const git = isGitSource(app.sourceType);
    const branch = app.gitBranch || "its branch";
    const image = app.containerImageSource ? imageReferenceLabel(app.containerImageSource) : "its image";
    if (!hasDeployment || state?.changes.includes(NEW_APP_CHANGE))
        return { label: "Deploy", description: git ? `Builds ${branch} and runs it.` : `Runs ${image}.` };
    if (state && changesWhatRuns(state.changes)) return deployChanges(state, branch);
    if (git) return deployCommit(branch, state);
    return { label: "Redeploy", description: `Runs ${image} again with the current settings.` };
}

/** Changed settings deploy with the commit the App runs; only Rebuild and deploy takes its branch's newest. */
function deployChanges({ changes, runningCommit }: DeployState, branch: string) {
    const changed = changes.filter((change) => change !== FAILED_DEPLOY_CHANGE).join(", ");
    const kept =
        runningCommit && keepsRunningCommit(changes)
            ? ` Keeps the running commit ${short(runningCommit)}; Rebuild and deploy takes the newest on ${branch}.`
            : "";
    return { label: "Deploy changes", description: `Changed since the running Deployment: ${changed}.${kept}` };
}

function deployCommit(branch: string, state?: DeployState) {
    const { runningCommit, branchHead } = state ?? {};
    if (runningCommit && runningCommit === branchHead)
        return {
            label: "Redeploy",
            description: `Runs ${short(runningCommit)}, the newest commit on ${branch}, again with the current settings.`,
        };
    if (runningCommit && branchHead)
        return {
            label: "Deploy latest commit",
            description: `Deploys ${short(branchHead)}, the newest commit on ${branch}, in place of the running ${short(runningCommit)}.`,
        };
    return {
        label: "Deploy latest commit",
        description: `Deploys the newest commit on ${branch} with the current settings.`,
    };
}
