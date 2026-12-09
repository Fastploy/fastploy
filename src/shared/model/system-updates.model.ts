import * as z from "zod";
import { isTimeZone } from "@/shared/format/date";
import type { ServerRole } from "@/shared/model/server-info.model";

export const systemUpdateSettingsZodModel = z.object({
    automaticSecurityUpdates: z.boolean(),
    automaticRestarts: z.boolean(),
    monthlyUpdates: z.boolean(),
    restartDay: z.number().int().min(0).max(6),
    restartHour: z.number().int().min(0).max(23),
    timeZone: z.string().refine(isTimeZone, "Choose a time zone."),
});

export type SystemUpdateSettingsModel = z.infer<typeof systemUpdateSettingsZodModel>;

/** What someone can start by hand: an install on every Server or one, or a restart. */
export const systemUpdateActionZodModel = z.enum(["UPDATE_SECURITY", "UPDATE_ALL", "RESTART_IF_NEEDED", "RESTART"]);
export type SystemUpdateAction = z.infer<typeof systemUpdateActionZodModel>;

export const systemUpdateActionLabels: Record<SystemUpdateAction, string> = {
    UPDATE_SECURITY: "Install security updates",
    UPDATE_ALL: "Install all updates",
    RESTART_IF_NEEDED: "Restart if needed",
    RESTART: "Restart",
};

export type SystemUpdateStepView = {
    id: string;
    serverName: string;
    action: SystemUpdateAction;
    state:
        | "PENDING"
        | "RUNNING"
        | "RESTARTING"
        | "CHECKING"
        | "COMMITTING"
        | "SETTLING"
        | "DONE"
        | "SKIPPED"
        | "FAILED";
    /** The kernel the Server ran before a restart, and the one the restart boots. */
    kernelBefore: string | null;
    kernelTarget: string | null;
    error: string | null;
    output: string | null;
    /** What a waiting restart waits for while its Server's Apps move to other Servers. */
    waitingFor: string | null;
    finishedAt: string | null;
};

export type SystemUpdateRunView = {
    id: string;
    trigger: "WINDOW" | "MANUAL";
    requestedByEmail: string | null;
    state: "RUNNING" | "COMPLETED" | "FAILED";
    lastError: string | null;
    createdAt: string;
    finishedAt: string | null;
    steps: SystemUpdateStepView[];
};

export type SystemUpdatesView = {
    settings: SystemUpdateSettingsModel;
    /** When automatic restarts next run, or null while they are off. */
    nextWindow: string | null;
    runs: SystemUpdateRunView[];
    serverOptions: { id: string; name: string; roles: ServerRole[] }[];
    /** One line per Server whose restarts skip a kernel that did not boot there. */
    kernelNotes: string[];
};
