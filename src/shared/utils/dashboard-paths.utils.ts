// Project URLs: `/:project/:environment/:app/:tab`, by stable IDs so a rename never breaks a link. Every link to a
// Project, an Environment, an App, a Stack or a Deployment, in the dashboard, an email, a GitHub comment, the CLI or an
// API answer, is built here.

/** An Environment of a Project, as every App and Stack row carries it. */
export type EnvironmentRef = {
    projectId: string;
    environmentId: string;
};

export type AppRef = EnvironmentRef & { appId: string };

const segment = (id: string) => `/${encodeURIComponent(id)}`;

/** The query string of `params`, leaving out the ones not given. */
function query(params: Record<string, string | undefined>) {
    const search = new URLSearchParams();
    for (const [name, value] of Object.entries(params)) if (value) search.set(name, value);
    const text = search.toString();
    return text ? `?${text}` : "";
}

/** A Project: it opens its default Environment. */
export const projectPath = (projectId: string) => segment(projectId);

export const environmentPath = ({ projectId, environmentId }: EnvironmentRef) =>
    `${projectPath(projectId)}${segment(environmentId)}`;

/** An App, at a tab and one Deployment's log when given: its panel on the canvas. */
export function appPath({
    appId,
    tab,
    section,
    logs,
    ...environment
}: AppRef & { tab?: string; section?: string; logs?: string }) {
    const tabSegment = tab ? segment(tab) : "";
    const fragment = section ? `#${section}` : "";
    return `${environmentPath(environment)}${segment(appId)}${tabSegment}${query({ logs })}${fragment}`;
}

export function stackPath({ stackId, tab, ...environment }: EnvironmentRef & { stackId: string; tab?: string }) {
    return `${environmentPath(environment)}/stacks${segment(stackId)}${tab ? segment(tab) : ""}`;
}

/** One Deployment's own page: its steps, its log and what it replaced. */
export const deploymentPath = (deploymentId: string) => `/deployments${segment(deploymentId)}`;

/** One Server of a Compute: the Compute's page with the Server's details open, as `?server=` names it. */
export const serverPath = (computeId: string, server: string) => `/compute${segment(computeId)}${query({ server })}`;
