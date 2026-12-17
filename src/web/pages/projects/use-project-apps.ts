import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import type { ProjectSummary } from "@/shared/contracts/app/projects";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { type LiveApp, liveAppOf, type ProjectApp, projectApps } from "./projects.utils";

const FIELDS = [
    "appId",
    "appName",
    "projectId",
    "environmentId",
    "deploymentStatus",
    "serving",
    "errorMessage",
    "deployStartedAt",
    "deploymentId",
] as const;

/**
 * Each Project's Apps as its card draws them, by Project id. The page reads only the parts of each live status a card
 * shows, as one flat list of plain values, so a status message that changes nothing drawn (a Replica's placement,
 * say) does not redraw the page; each Project's Apps are worked out once when one does.
 */
export function useProjectApps(projects: ProjectSummary[] | undefined): Map<string, ProjectApp[]> {
    const loading = useAppStatus((state) => state.isLoading);
    const values = useAppStatus(
        useShallow((state) =>
            Array.from(state.appStatus.values()).flatMap((status) => {
                const live = liveAppOf(status);
                return FIELDS.map((field) => live[field]);
            }),
        ),
    );
    return useMemo(() => {
        const byProject = new Map<string, LiveApp[]>();
        for (let start = 0; start < values.length; start += FIELDS.length) {
            const live = Object.fromEntries(FIELDS.map((field, index) => [field, values[start + index]])) as LiveApp;
            byProject.set(live.projectId, [...(byProject.get(live.projectId) ?? []), live]);
        }
        return new Map(
            (projects ?? []).map((project) => [
                project.id,
                projectApps(project, loading ? undefined : (byProject.get(project.id) ?? [])),
            ]),
        );
    }, [projects, loading, values]);
}
