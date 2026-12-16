import type { GlobalBuildJobModel } from "@/shared/model/global-build-job.model";

export const ALL = "all";

/** The Status picker's choices: the server's `state` groups, or one stored status. */
export type StateFilter = "all" | "active" | "APPLIED" | "SUPERSEDED" | "failed" | "CANCELLED";

export type Filters = { search: string; projectId: string; environmentId: string; state: StateFilter };

export const NO_FILTERS: Filters = { search: "", projectId: ALL, environmentId: ALL, state: ALL };

/** Whether any filter narrows the list; the Status filter counts only where it applies. */
export function isFiltered(filters: Filters, { withState = true } = {}) {
    return (
        Boolean(filters.search.trim()) ||
        filters.projectId !== ALL ||
        filters.environmentId !== ALL ||
        (withState && filters.state !== ALL)
    );
}

type StateQuery = { state?: "active" | "failed"; status?: "APPLIED" | "SUPERSEDED" | "CANCELLED" };

const STATE_QUERY: Record<Exclude<StateFilter, "all">, StateQuery> = {
    active: { state: "active" },
    failed: { state: "failed" },
    APPLIED: { status: "APPLIED" },
    SUPERSEDED: { status: "SUPERSEDED" },
    CANCELLED: { status: "CANCELLED" },
};

/** The list's query for these filters: none of them adds a key, so the unfiltered list is the one the loader read. */
export function deploymentsQuery(
    filters: Filters,
    search: string,
): StateQuery & {
    search?: string;
    projectId?: string;
    environmentId?: string;
} {
    return {
        ...(search ? { search } : {}),
        ...(filters.projectId !== ALL ? { projectId: filters.projectId } : {}),
        ...(filters.environmentId !== ALL ? { environmentId: filters.environmentId } : {}),
        ...(filters.state !== ALL ? STATE_QUERY[filters.state] : {}),
    };
}

/** The Builds the filters keep, as the Deployments search reads: the App, the commit's SHA or its message. */
export function filterBuilds(builds: GlobalBuildJobModel[], filters: Filters) {
    const search = filters.search.trim().toLowerCase();
    return builds.filter(
        (build) =>
            (filters.projectId === ALL || build.projectId === filters.projectId) &&
            (filters.environmentId === ALL || build.environmentId === filters.environmentId) &&
            (!search ||
                [build.appName, build.gitCommit, build.gitCommitMessage ?? ""].some((text) =>
                    text.toLowerCase().includes(search),
                )),
    );
}
