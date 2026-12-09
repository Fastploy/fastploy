import type * as z from "zod";
import type { appResourceLimitsZodModel } from "@/shared/model/app-resource-limits.model";

/**
 * When a saved App setting takes effect: `staged` waits in Review for the next deploy, `live` applies at once (with
 * Undo), and `noRestart` is saved and applied without restarting the App.
 */
type Behaviour = "staged" | "live" | "noRestart";

export type FieldId = keyof z.input<typeof appResourceLimitsZodModel>;

/** A field without an entry fails typecheck. */
export const fieldBehaviour: Record<FieldId, Behaviour> = {
    memoryReservation: "staged",
    memoryLimit: "staged",
    cpuReservation: "staged",
    cpuLimit: "staged",
    replicas: "staged",
    autoscalingEnabled: "staged",
    autoscalingMinReplicas: "staged",
    autoscalingMaxReplicas: "staged",
    autoscalingCpuUtilization: "staged",
    availabilityMode: "staged",
};

/** What saving the fields says: a staged field among them waits for a deploy, so the card says to deploy. */
const SAVED_NOTICE: Record<Behaviour, string> = {
    staged: "Deploy the App to apply them.",
    noRestart: "Applied without a restart.",
    live: "Applied.",
};

/** The notice for saving `fields` together: the slowest behaviour among them decides. */
export function savedNoticeOf(fields: readonly FieldId[]): string {
    const behaviours = new Set(fields.map((field) => fieldBehaviour[field]));
    if (behaviours.has("staged")) return SAVED_NOTICE.staged;
    return behaviours.has("noRestart") ? SAVED_NOTICE.noRestart : SAVED_NOTICE.live;
}
