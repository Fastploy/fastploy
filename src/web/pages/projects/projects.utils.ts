import type { ProjectSummary } from "@/shared/contracts/app/projects";
import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";
import type { DeploymentStatus } from "@/shared/model/deployment-info.model";
import { type CellState, liveCellState } from "@/web/lib/utils/app-state.utils";
import { cellLayout } from "../overview/overview.utils";

/** One of a Project's Apps as its card draws it, from the live status once that has loaded. */
export type ProjectApp = {
    id: string;
    name: string;
    environmentId: string;
    environmentName: string;
    cell: CellState;
    status?: DeploymentStatus;
    /** The first line of why its newest deploy failed, while that is the one that counts. */
    failure?: string;
    /** When its newest deploy started (the Deployment, or a Start or restart of one). */
    deployStartedAt?: string;
};

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * A Project's Apps: the live statuses that name it once they have loaded, each Environment's Apps together in the
 * Project's order of Environments; before that, the Apps the list read, still being checked.
 */
export function projectApps(
    project: Pick<ProjectSummary, "id" | "apps" | "environments">,
    statuses: AppLiveStatusModel[] | undefined,
): ProjectApp[] {
    const environments = new Map(project.environments.map(({ id, name }, index) => [id, { name, index }]));
    const environmentOf = (id: string) => environments.get(id) ?? { name: "", index: environments.size };
    if (!statuses) {
        return project.apps.map(({ id }) => ({
            id,
            name: "App",
            environmentId: "",
            environmentName: "",
            cell: "checking",
        }));
    }
    return statuses
        .filter(({ projectId }) => projectId === project.id)
        .map((status) => ({ status, environment: environmentOf(status.environmentId) }))
        .sort((a, b) => a.environment.index - b.environment.index)
        .map(({ status, environment }) => ({
            id: status.appId,
            name: status.appName,
            environmentId: status.environmentId,
            environmentName: environment.name,
            cell: liveCellState(status),
            status: status.deploymentStatus,
            failure: status.errorMessage?.trim().split("\n")[0] || undefined,
            deployStartedAt: status.hasDeployment ? status.deploymentStartedAt : undefined,
        }));
}

/** "6 Apps · 3 Environments". */
export function projectCounts(appCount: number, environmentCount: number) {
    return `${plural(appCount, "App")} · ${plural(environmentCount, "Environment")}`;
}

/** The Apps whose newest deploy failed, those still serving the previous one included. */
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
    return [projectName, ...apps.map(({ name }) => name)].some((name) => name.toLowerCase().includes(words));
}

/** The line under the title: how many Projects and Apps, and how many deploys failed if any. */
export function projectsSummary(projectCount: number, appCount: number, failedCount: number) {
    if (projectCount === 0) return { counts: "No Projects yet", failed: undefined };
    return {
        counts: `${plural(projectCount, "Project")} · ${plural(appCount, "App")}`,
        failed: failedCount > 0 ? `${plural(failedCount, "failed Deployment")}` : undefined,
    };
}

/**
 * A card fits eight cells on a line, seven on a narrow card or a phone; past that its last one counts the rest. Both
 * lines render and CSS shows the one that fits, so the card never measures itself.
 */
export const cardCellLayout = (count: number) => cellLayout(count, 8, 7);
