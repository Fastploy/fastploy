import * as z from "zod";
import { agentProgressZodModel, serverInstallStateZodModel } from "@/shared/agent-protocol/v1/enroll";
import { type ActivitySpec, defineContract } from "@/shared/api/contract";
import { buildSettingsZodModel } from "@/shared/model/build-settings.model";
import { computeCreateZodModel } from "@/shared/model/compute-management.model";
import { registryStorageLocationSettingsZodModel } from "@/shared/model/registry-storage-location-settings.model";
import { serverInfoZodModel, serverRolesZodModel } from "@/shared/model/server-info.model";
import { serverResourceZodModel } from "@/shared/model/server-resource.model";
import { systemUpdateActionZodModel, systemUpdateSettingsZodModel } from "@/shared/model/system-updates.model";

const computeParams = z.object({ computeId: z.string() });
/** 404 for anyone else. */
const computeAdmin = { kind: "resource", resource: "compute", param: "computeId", level: "write" } as const;
const computeRead = { ...computeAdmin, level: "read" } as const;
const organizationAdmin = { kind: "organization", role: "admin" } as const;
/** Every Compute change may move the list, the Compute's page and its settings: all of them read again. */
const computes = () => [["app", "computes"] as const];
/** Looked up within the Compute. */
const serverName = z.string().min(1).max(253);

const computeSummary = z.object({
    id: z.string(),
    name: z.string(),
    status: z.string(),
    serverCount: z.number().optional(),
    projectCount: z.number(),
    environmentCount: z.number(),
    appCount: z.number(),
});

const computeDatabase = z.object({
    id: z.string(),
    name: z.string(),
    projectId: z.string(),
    projectName: z.string(),
    environmentId: z.string(),
    environmentName: z.string(),
    serverName: z.string(),
    volumeId: z.string(),
    moving: z.boolean(),
});
export type ComputeDatabase = z.infer<typeof computeDatabase>;

const serverSetup = z.object({ computeId: z.string(), installerCommand: z.string(), setupCode: z.string() });

const lifecycleNode = z.object({
    name: z.string(),
    status: z.string(),
    phase: z.string().optional(),
    attempts: z.number(),
    lastError: z.string().nullable().optional(),
    silent: z.boolean().optional(),
    /** Phase DRAIN only. */
    waitingFor: z.string().nullable().optional(),
    install: serverInstallStateZodModel.nullable().optional(),
});

const decommissionState = z.object({
    status: z.enum(["NONE", "PENDING", "RUNNING", "PARTIAL", "SUCCEEDED"]),
    totalNodes: z.number(),
    cleanedNodes: z.number(),
    failedNodes: z.number(),
    pendingNodes: z.number(),
    lastError: z.string().nullable().optional(),
    nodes: z.array(lifecycleNode),
});

const computePage = z.object({
    compute: computeSummary.pick({
        id: true,
        name: true,
        status: true,
    }),
    /** Null while the Compute cannot answer. */
    servers: z.array(serverInfoZodModel.extend({ resources: serverResourceZodModel.optional() })).nullable(),
    /** The Server whose loss would leave Apps without room on the others, and those Apps. */
    shortestRoom: z.object({ server: z.string(), apps: z.array(z.string()) }).nullable(),
    lifecycleNodes: z.array(lifecycleNode),
    environmentCount: z.number(),
    appCount: z.number(),
    /** They block removing it. */
    projects: z.array(z.object({ id: z.string(), name: z.string() })),
    publicAddresses: z.array(z.string()),
    /** Shared Volumes count once. */
    volumes: z.object({ count: z.number().int(), requestedMb: z.number() }),
});

const isoDate = z.string().nullable();
const systemUpdatesView = z.object({
    settings: systemUpdateSettingsZodModel,
    nextWindow: isoDate,
    runs: z.array(
        z.object({
            id: z.string(),
            trigger: z.enum(["WINDOW", "MANUAL"]),
            requestedByEmail: z.string().nullable(),
            state: z.enum(["RUNNING", "COMPLETED", "FAILED"]),
            lastError: z.string().nullable(),
            createdAt: z.string(),
            finishedAt: isoDate,
            steps: z.array(
                z.object({
                    id: z.string(),
                    serverName: z.string(),
                    action: systemUpdateActionZodModel,
                    state: z.enum([
                        "PENDING",
                        "RUNNING",
                        "RESTARTING",
                        "CHECKING",
                        "COMMITTING",
                        "SETTLING",
                        "DONE",
                        "SKIPPED",
                        "FAILED",
                    ]),
                    kernelBefore: z.string().nullable(),
                    kernelTarget: z.string().nullable(),
                    error: z.string().nullable(),
                    output: z.string().nullable(),
                    waitingFor: z.string().nullable(),
                    finishedAt: isoDate,
                }),
            ),
        }),
    ),
    serverOptions: z.array(z.object({ id: z.string(), name: z.string(), roles: serverRolesZodModel })),
    kernelNotes: z.array(z.string()),
});

const onServer = (action: string, verb: string): ActivitySpec => ({
    action,
    target: (input) => ({ type: "compute", id: input.params?.computeId ?? "" }),
    summary: (input) => `${verb} the Server ${String((input.body as { server?: string } | undefined)?.server ?? "")}`,
});

export const computeContracts = {
    listComputes: defineContract({
        surface: "app",
        method: "GET",
        path: "/computes",
        summary: "The Organization's Computes, with how many Servers, Environments and Apps each holds",
        response: z.array(computeSummary),
        access: organizationAdmin,
    }),
    createCompute: defineContract({
        surface: "app",
        method: "POST",
        path: "/computes",
        summary: "Add a Compute and the installer command for its first Server",
        body: computeCreateZodModel,
        response: serverSetup.extend({ computeName: z.string() }),
        access: organizationAdmin,
        invalidates: computes,
        activity: {
            action: "compute.create",
            target: (_input, output) => ({ type: "compute", id: (output as { computeId?: string })?.computeId ?? "" }),
            summary: (input) => `Added the Compute ${(input.body as { name?: string } | undefined)?.name ?? ""}`,
        },
    }),
    createServerSetup: defineContract({
        surface: "app",
        method: "POST",
        path: "/computes/:computeId/server-command",
        summary:
            "The installer command for one more Server joining with these roles, with a new setup code; earlier codes stay valid",
        params: computeParams,
        body: z.object({ roles: serverRolesZodModel }),
        response: serverSetup,
        access: computeAdmin,
    }),
    getServerInstall: defineContract({
        surface: "app",
        method: "POST",
        path: "/computes/:computeId/server-install",
        summary:
            "The install a setup code started: its reported steps and the Server it enrolled; a POST, as the code is a secret",
        params: computeParams,
        body: z.object({ setupCode: z.string().min(1).max(100) }),
        response: z.object({
            steps: z.array(agentProgressZodModel.pick({ step: true, state: true, detail: true })),
            serverName: z.string().nullable(),
        }),
        access: computeAdmin,
    }),
    getCompute: defineContract({
        surface: "app",
        method: "GET",
        path: "/computes/:computeId",
        summary: "The Compute page: its Servers, roles, removals in progress, addresses, workloads and Fastploy OS",
        params: computeParams,
        response: computePage,
        access: computeRead,
    }),
    listComputeDatabases: defineContract({
        surface: "app",
        method: "GET",
        path: "/computes/:computeId/databases",
        summary: "The databases on the Compute's Servers, each with its Server and the Volume that moves it",
        params: computeParams,
        response: z.array(computeDatabase),
        access: computeRead,
    }),
    setServerRoles: defineContract({
        surface: "app",
        method: "POST",
        path: "/computes/:computeId/servers/roles",
        summary: "Give one of the Compute's Servers its roles: Apps, Databases or both, or Builds, and Web traffic",
        params: computeParams,
        body: z.object({ server: serverName, roles: serverRolesZodModel }),
        response: z.undefined(),
        access: computeAdmin,
        invalidates: computes,
    }),
    getComputeRemoval: defineContract({
        surface: "app",
        method: "GET",
        path: "/computes/:computeId/removal",
        summary: "How the Compute can be removed, and how many Environments still run on it",
        params: computeParams,
        response: z.object({ kind: z.enum(["DRAFT", "MANAGED", "UNMANAGED"]), environmentCount: z.number() }),
        access: computeRead,
    }),
    getComputeDecommission: defineContract({
        surface: "app",
        method: "GET",
        path: "/computes/:computeId/decommission",
        summary: "How far uninstalling Fastploy from the Compute's Servers has come",
        params: computeParams,
        response: decommissionState,
        access: computeRead,
    }),
    removeCompute: defineContract({
        surface: "app",
        method: "POST",
        path: "/computes/:computeId/remove",
        summary: "Uninstall Fastploy from the Compute, forget it, or discard its unfinished setup",
        params: computeParams,
        body: z.object({
            confirmation: z.string(),
            mode: z.enum(["UNINSTALL", "FORGET", "CANCEL_SETUP"]),
            eraseData: z.boolean(),
        }),
        response: z.object({ deleted: z.boolean() }),
        access: computeAdmin,
        destructive: true,
        invalidates: computes,
        activity: {
            action: "compute.remove",
            target: (input) => ({ type: "compute", id: input.params?.computeId ?? "" }),
            summary: (input) => {
                const mode = (input.body as { mode?: string } | undefined)?.mode;
                if (mode === "FORGET") return "Forgot the Compute";
                return mode === "CANCEL_SETUP" ? "Discarded the Compute's setup" : "Started uninstalling the Compute";
            },
        },
    }),
    retryComputeCleanup: defineContract({
        surface: "app",
        method: "POST",
        path: "/computes/:computeId/cleanup/retry",
        summary: "Try the Servers' cleanup again after it failed",
        params: computeParams,
        response: z.undefined(),
        access: computeAdmin,
        invalidates: computes,
    }),
    removeServer: defineContract({
        surface: "app",
        method: "POST",
        path: "/computes/:computeId/servers/remove",
        summary: "Move a Server's Apps elsewhere, then uninstall Fastploy from it",
        params: computeParams,
        body: z.object({ server: serverName, eraseData: z.boolean() }),
        response: z.undefined(),
        access: computeAdmin,
        destructive: true,
        invalidates: computes,
        activity: onServer("server.remove", "Started removing"),
    }),
    retryServerCleanup: defineContract({
        surface: "app",
        method: "POST",
        path: "/computes/:computeId/servers/cleanup/retry",
        summary: "Try a Server's cleanup again after it failed",
        params: computeParams,
        body: z.object({ server: serverName }),
        response: z.undefined(),
        access: computeAdmin,
        invalidates: computes,
    }),
    keepServer: defineContract({
        surface: "app",
        method: "POST",
        path: "/computes/:computeId/servers/keep",
        summary: "Keep a Server whose removal stopped, or dismiss why it stopped",
        params: computeParams,
        body: z.object({ server: serverName }),
        response: z.undefined(),
        access: computeAdmin,
        invalidates: computes,
    }),
    forgetServer: defineContract({
        surface: "app",
        method: "POST",
        path: "/computes/:computeId/servers/forget",
        summary: "Disconnect a Server from Fastploy without cleaning it up",
        params: computeParams,
        body: z.object({ server: serverName, confirmation: z.string() }),
        response: z.undefined(),
        access: computeAdmin,
        destructive: true,
        invalidates: computes,
        activity: onServer("server.forget", "Forgot"),
    }),
    getBuildSettings: defineContract({
        surface: "app",
        method: "GET",
        path: "/computes/:computeId/build-settings",
        summary: "How much CPU and memory each build gets, and which Server runs builds",
        params: computeParams,
        response: z.object({
            memoryReservation: z.number(),
            memoryLimit: z.number(),
            cpuReservation: z.number(),
            cpuLimit: z.number(),
            buildServer: z.string().nullable().optional(),
        }),
        access: computeRead,
    }),
    saveBuildSettings: defineContract({
        surface: "app",
        method: "POST",
        path: "/computes/:computeId/build-settings",
        summary: "Set the build capacity; a blank value saves the default",
        params: computeParams,
        body: buildSettingsZodModel,
        response: z.undefined(),
        access: computeAdmin,
        invalidates: computes,
    }),
    getRegistryStorage: defineContract({
        surface: "app",
        method: "GET",
        path: "/computes/:computeId/registry-storage",
        summary: "Where built images are kept, the buckets that could keep them, and the Server that serves them",
        params: computeParams,
        response: z.object({
            location: z.string(),
            storageConnections: z.array(z.object({ id: z.string(), name: z.string() })),
            servedBy: z.string().nullable(),
        }),
        access: computeRead,
    }),
    setRegistryStorage: defineContract({
        surface: "app",
        method: "POST",
        path: "/computes/:computeId/registry-storage",
        summary: "Keep built images in Fastploy's storage or a Storage Connection; the new place starts empty",
        params: computeParams,
        body: registryStorageLocationSettingsZodModel,
        response: z.undefined(),
        access: computeAdmin,
        invalidates: computes,
    }),
    getSystemUpdates: defineContract({
        surface: "app",
        method: "GET",
        path: "/computes/:computeId/system-updates",
        summary: "The automatic update settings, the next restart window, and the update runs",
        params: computeParams,
        response: systemUpdatesView,
        access: computeRead,
    }),
    saveSystemUpdateSettings: defineContract({
        surface: "app",
        method: "POST",
        path: "/computes/:computeId/system-updates/settings",
        summary: "Set automatic security updates, restarts, monthly updates and the restart window",
        params: computeParams,
        body: systemUpdateSettingsZodModel,
        response: z.undefined(),
        access: computeAdmin,
        invalidates: computes,
    }),
    startSystemUpdate: defineContract({
        surface: "app",
        method: "POST",
        path: "/computes/:computeId/system-updates",
        summary: "Install updates or restart now, on every Server one at a time or on one",
        params: computeParams,
        body: z.object({ action: systemUpdateActionZodModel, serverId: z.string().min(1).nullable() }),
        response: z.undefined(),
        access: computeAdmin,
        invalidates: computes,
    }),
};
