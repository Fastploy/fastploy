import * as z from "zod";

/** What a Server's step of a Fastploy OS update takes: its Agent, its runtime, its proxy. */
const maintenanceComponentZodModel = z.enum(["AGENT", "RUNTIME", "PROXY"]);
type MaintenanceComponentModel = z.infer<typeof maintenanceComponentZodModel>;

export const maintenanceComponentLabels: Record<MaintenanceComponentModel, string> = {
    AGENT: "Agent",
    RUNTIME: "Runtime",
    PROXY: "Proxy",
};

const maintenanceStepViewZodModel = z.object({
    id: z.string(),
    serverName: z.string(),
    state: z.enum(["PENDING", "DRAINING", "UPDATING", "DONE", "SKIPPED", "FAILED"]),
    /** What the Server updates while the step is updating, or updated last. */
    component: maintenanceComponentZodModel.nullable(),
    error: z.string().nullable(),
    /** What a draining Server waits for while its Apps move to other Servers. */
    waitingFor: z.string().nullable(),
    finishedAt: z.date().nullable(),
});

const maintenanceRunViewZodModel = z.object({
    id: z.string(),
    computeName: z.string(),
    bundleVersion: z.string(),
    platformVersion: z.string(),
    canary: z.boolean(),
    state: z.enum(["RUNNING", "COMPLETED", "FAILED", "SUPERSEDED"]),
    lastError: z.string().nullable(),
    createdAt: z.date(),
    finishedAt: z.date().nullable(),
    steps: z.array(maintenanceStepViewZodModel),
});

export type MaintenanceRunView = z.infer<typeof maintenanceRunViewZodModel>;

export const operatorMaintenanceViewZodModel = z.object({
    /** The Fastploy OS the running release ships, or null without a release that pins a Server bundle. */
    target: z.object({ platformVersion: z.string(), version: z.string() }).nullable(),
    /** Why the fleet's runs of that version have not started, or null once they may. */
    fleetWaitingFor: z.string().nullable(),
    runs: z.array(maintenanceRunViewZodModel),
});

export type OperatorMaintenanceView = z.infer<typeof operatorMaintenanceViewZodModel>;

/** Whether a Fastploy OS update is running, which the Maintenance page reads more often meanwhile. */
export const updatesRunning = (view: OperatorMaintenanceView) => view.runs.some((run) => run.state === "RUNNING");
