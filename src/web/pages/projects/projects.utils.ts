import type { ProjectCardApp, ProjectSummary } from "@/shared/contracts/app/projects";
import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";
import type { DeploymentStatus } from "@/shared/model/deployment-info.model";
import { type CellState, cellLayout, isServing, liveCellState } from "@/web/lib/utils/app-state.utils";

/** The parts of an App's live status a card draws, so a status message that changes nothing else redraws nothing. */
export type LiveApp = {
    appId: string;
    appName: string;
    projectId: string;
    environmentId: string;
    deploymentStatus: DeploymentStatus;
    /** It has a ready Replica. */
    serving: boolean;
    /** Why its newest deploy failed, set only on a deploy that failed. */
    errorMessage?: string;
    /** When its newest deploy started, for an App that has one. */
    deployStartedAt?: string;
    /** The Deployment that deploy is of. */
    deploymentId?: string;
};

export function liveAppOf(status: AppLiveStatusModel): LiveApp {
    return {
        appId: status.appId,
        appName: status.appName,
        projectId: status.projectId,
        environmentId: status.environmentId,
        deploymentStatus: status.deploymentStatus,
        serving: isServing(status),
        errorMessage: status.errorMessage ?? undefined,
        deployStartedAt: status.hasDeployment ? status.deploymentStartedAt : undefined,
        deploymentId: status.hasDeployment ? status.deploymentId : undefined,
    };
}

/** One of a Project's Apps as its card draws it, from the live status once that has loaded. */
export type ProjectApp = {
    id: string;
    /** Empty while its live status loads: the list reads only its id. */
    name: string;
    environmentId: string;
    environmentName: string;
    cell: CellState;
    status?: DeploymentStatus;
    /** The first line of why its newest deploy failed, while that is the one that counts. */
    failure?: string;
    /**
     * Its newest deploy is known to have failed: it still serves the previous one, or it carries the failure's
     * reason. An App failed with neither may have crashed after a good deploy.
     */
    deployFailed: boolean;
    /** When its newest deploy started (the Deployment, or a Start or restart of one). */
    deployStartedAt?: string;
    /** For its logo, as the canvas draws it. */
    appType: string;
    iconSource: string | null;
    /** The Internet reaches it. */
    public: boolean;
    /**
     * Who started the Deployment its newest deploy is of, while that is the newest one the list read: a list read
     * before someone else deployed names nobody rather than the wrong person.
     */
    deployedBy?: string;
};

/** What the list read of an App, for one it did not read yet: the App glyph, private. */
const drawnOf = (app: ProjectCardApp | undefined) => ({
    appType: app?.appType ?? "APP",
    iconSource: app?.iconSource ?? null,
    public: app?.public ?? false,
});

const deployerOf = (app: ProjectCardApp | undefined, deploymentId: string | undefined) =>
    (app?.lastDeployment && app.lastDeployment.id === deploymentId && app.lastDeployment.triggeredBy) || undefined;

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * A Project's Apps: the live statuses that name it once they have loaded, each Environment's Apps together in the
 * Project's order of Environments; before that, the Apps the list read, still being checked.
 */
export function projectApps(
    project: Pick<ProjectSummary, "id" | "apps" | "environments">,
    statuses: LiveApp[] | undefined,
): ProjectApp[] {
    const environments = new Map(project.environments.map(({ id, name }, index) => [id, { name, index }]));
    const environmentOf = (id: string) => environments.get(id) ?? { name: "", index: environments.size };
    const listed = new Map(project.apps.map((app) => [app.id, app]));
    if (!statuses) {
        return project.apps.map((app) => ({
            ...drawnOf(app),
            id: app.id,
            name: "",
            environmentId: app.environmentId,
            environmentName: "",
            cell: "checking",
            deployFailed: false,
        }));
    }
    return statuses
        .filter(({ projectId }) => projectId === project.id)
        .map((status) => ({ status, environment: environmentOf(status.environmentId) }))
        .sort((a, b) => a.environment.index - b.environment.index)
        .map(({ status, environment }) => {
            const cell = liveCellState(status.deploymentStatus, status.serving);
            const failure = status.errorMessage?.trim().split("\n")[0] || undefined;
            const app = listed.get(status.appId);
            return {
                ...drawnOf(app),
                deployedBy: deployerOf(app, status.deploymentId),
                id: status.appId,
                name: status.appName,
                environmentId: status.environmentId,
                environmentName: environment.name,
                cell,
                status: status.deploymentStatus,
                failure,
                deployFailed: cell === "attn" || (cell === "failed" && Boolean(failure)),
                deployStartedAt: status.deployStartedAt,
            };
        });
}

/** "6 Apps · 3 Environments". */
export function projectCounts(appCount: number, environmentCount: number) {
    return `${plural(appCount, "App")} · ${plural(environmentCount, "Environment")}`;
}

/** The Apps that failed, or whose newest deploy did while they still serve the previous one. */
export const failedApps = (apps: ProjectApp[]) => apps.filter(({ cell }) => cell === "failed" || cell === "attn");

/** What a card's foot says happened last: an App deploying now, else the App whose deploy started last. */
export function lastActivity(apps: ProjectApp[]): { app: ProjectApp; deploying: boolean } | undefined {
    const deploying = apps.find(({ cell }) => cell === "deploying");
    if (deploying) return { app: deploying, deploying: true };
    const latest = apps
        .filter(({ deployStartedAt }) => deployStartedAt)
        .sort((a, b) => Date.parse(b.deployStartedAt ?? "") - Date.parse(a.deployStartedAt ?? ""))[0];
    return latest && { app: latest, deploying: false };
}

/** A Project matches by its own name or any of its Apps'. */
export function matchesSearch(projectName: string, apps: ProjectApp[], query: string) {
    const words = query.trim().toLowerCase();
    if (!words) return true;
    // An App still loading has no name yet to match.
    return [projectName, ...apps.map(({ name }) => name)].some((name) => name && name.toLowerCase().includes(words));
}

/**
 * The line under the title: how many Projects and Apps, and the failed ones if any. An App whose newest deploy is
 * known to have failed counts as a failed Deployment; one failed without that proof (it may have crashed after a
 * good deploy) as a failed App.
 */
export function projectsSummary(projectCount: number, apps: ProjectApp[]) {
    if (projectCount === 0) return { counts: "No Projects yet", failed: [] };
    const failed = failedApps(apps);
    const deploys = failed.filter(({ deployFailed }) => deployFailed).length;
    const others = failed.length - deploys;
    return {
        counts: `${plural(projectCount, "Project")} · ${plural(apps.length, "App")}`,
        failed: [
            ...(deploys > 0 ? [plural(deploys, "failed Deployment")] : []),
            ...(others > 0 ? [plural(others, "failed App")] : []),
        ],
    };
}

/** What a card's failed count says of one App on hover: that its deploy failed only when that is known. */
export const failedWords = ({ name, deployFailed }: ProjectApp) =>
    `${name} · ${deployFailed ? "Last deploy failed" : "Failed"}`;

/**
 * A card fits eight cells on a line, seven on a narrow card or a phone; past that its last one counts the rest. Both
 * lines render and CSS shows the one that fits, so the card never measures itself.
 */
export const cardCellLayout = (count: number) => cellLayout(count, 8, 7);
