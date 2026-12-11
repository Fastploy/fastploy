import type { ServerInstallState } from "@/shared/agent-protocol/v1/enroll";
import type { ComputeNodeLifecycleModel, ComputeServerModel } from "@/shared/model/compute-management.model";
import type { ProjectExtendedModel } from "@/shared/model/project-extended.model";
import type { ServerInfoModel } from "@/shared/model/server-info.model";
import type { ServerResourceModel } from "@/shared/model/server-resource.model";

type LifecycleNodeRecord = Pick<ComputeNodeLifecycleModel, "name" | "status"> & {
    lastError: string | null;
    drainWaitingFor: string | null;
    cleanupTask: { mode: string; attempts: number; lastError: string | null } | null;
    install: ServerInstallState | null;
};

export function getProjectsForCompute(projects: ProjectExtendedModel[], computeId: string) {
    return projects.filter((project) =>
        project.environments.some((environment) => environment.computeId === computeId),
    );
}

export function getEnvironmentIds(projects: ProjectExtendedModel[], computeId: string) {
    return new Set(
        projects.flatMap((project) =>
            project.environments.filter((environment) => environment.computeId === computeId).map(({ id }) => id),
        ),
    );
}

export function countComputeApps(projects: ProjectExtendedModel[], environmentIds: Set<string>) {
    return projects.reduce(
        (count, project) =>
            count + project.apps.filter(({ environmentId }) => environmentIds.has(environmentId)).length,
        0,
    );
}

export function withServerResources(
    serverInfo: ServerInfoModel[] | undefined,
    resources: ServerResourceModel[] | undefined,
): ComputeServerModel[] {
    const resourceByName = new Map(resources?.map((resource) => [resource.name, resource]));
    return (serverInfo ?? []).map((server) => ({ ...server, resources: resourceByName.get(server.name) }));
}

export function toLifecycleNode(node: LifecycleNodeRecord): ComputeNodeLifecycleModel {
    return {
        name: node.name,
        status: node.status,
        phase: node.cleanupTask?.mode,
        attempts: node.cleanupTask?.attempts ?? 0,
        lastError: node.cleanupTask?.lastError ?? node.lastError,
        waitingFor: node.cleanupTask?.mode === "DRAIN" ? node.drainWaitingFor : null,
        install: node.install,
    };
}
