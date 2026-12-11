import type { Compute } from "@prisma/client";
import * as z from "zod";
import type { ServerInstallState } from "../agent-protocol/v1/enroll";
import type { ServerInfoModel } from "./server-info.model";
import type { ServerResourceModel } from "./server-resource.model";

export const computeCreateZodModel = z.object({
    name: z.string().trim().min(1, "Enter a Compute name.").max(80, "Compute name cannot exceed 80 characters."),
});

/** Lifecycle states of a Server that is leaving its Compute, or failed to: it no longer counts as one of its Servers. */
export const LEAVING_SERVER_STATUSES = ["DECOMMISSIONING", "CLEANED", "ERROR"];

export type ComputeOptionModel = Pick<Compute, "id" | "name">;

type ComputeSummaryModel = Pick<Compute, "id" | "name" | "status" | "publicIpv4"> & {
    serverCount?: number;
    projectCount: number;
    environmentCount: number;
    appCount: number;
};

export const toComputeOption = ({ id, name }: ComputeOptionModel): ComputeOptionModel => ({ id, name });

export const toComputeSummary = (
    { id, name, status, publicIpv4 }: Pick<Compute, "id" | "name" | "status" | "publicIpv4">,
    metrics: Pick<ComputeSummaryModel, "serverCount" | "projectCount" | "environmentCount" | "appCount">,
): ComputeSummaryModel => ({ id, name, status, publicIpv4, ...metrics });

export function countComputeWorkloads(
    computeId: string,
    projects: { environments: { id: string; computeId: string }[]; apps: { environmentId: string }[] }[],
): Pick<ComputeSummaryModel, "projectCount" | "environmentCount" | "appCount"> {
    const environmentIds = new Set(
        projects.flatMap(({ environments }) =>
            environments.filter((environment) => environment.computeId === computeId).map(({ id }) => id),
        ),
    );
    return {
        projectCount: projects.filter(({ environments }) =>
            environments.some((environment) => environment.computeId === computeId),
        ).length,
        environmentCount: environmentIds.size,
        appCount: projects.reduce(
            (count, { apps }) => count + apps.filter(({ environmentId }) => environmentIds.has(environmentId)).length,
            0,
        ),
    };
}

export type ComputeDecommissionStateModel = {
    status: "NONE" | "PENDING" | "RUNNING" | "PARTIAL" | "SUCCEEDED";
    totalNodes: number;
    cleanedNodes: number;
    failedNodes: number;
    pendingNodes: number;
    lastError?: string | null;
    nodes: Array<{
        name: string;
        status: string;
        phase?: string;
        attempts: number;
        lastError?: string | null;
        /** Cleanup waits on this Server, but its lifecycle Agent has not checked in lately. */
        silent?: boolean;
        /** While its Apps move to other Servers before the uninstall (phase DRAIN): what that waits for now. */
        waitingFor?: string | null;
        /** Only while its install has not finished. */
        install?: ServerInstallState | null;
    }>;
};

export type ComputeNodeLifecycleModel = ComputeDecommissionStateModel["nodes"][number];

export type ComputeServerModel = ServerInfoModel & {
    resources?: ServerResourceModel;
};

export type ComputeRemovalContext = {
    kind: "DRAFT" | "MANAGED" | "UNMANAGED";
    environmentCount: number;
};
