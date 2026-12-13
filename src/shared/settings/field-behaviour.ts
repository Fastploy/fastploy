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

/** A save toast's second line, or how to word it for the number of changes saved. */
export type SavedDescription = string | ((changes: number) => string);

/** The second line for `changes` saved changes. */
export function describeSaved(description: SavedDescription | undefined, changes: number) {
    return typeof description === "function" ? description(changes) : description;
}

/** What a save that waits for a deploy says, for the number of changes it saved. */
export const deployToApply = (changes: number) =>
    `Deploy the App to apply the ${changes === 1 ? "change" : "changes"}.`;

/** What saving the fields says: a staged field among them waits for a deploy, so the card says to deploy. */
const SAVED_NOTICE: Record<Behaviour, SavedDescription> = {
    staged: deployToApply,
    noRestart: "Applied without a restart.",
    live: "Applied.",
};

/** The notice for saving `fields` together: the slowest behaviour among them decides. */
export function savedNoticeOf(fields: readonly FieldId[]): SavedDescription {
    const behaviours = new Set(fields.map((field) => fieldBehaviour[field]));
    if (behaviours.has("staged")) return SAVED_NOTICE.staged;
    return behaviours.has("noRestart") ? SAVED_NOTICE.noRestart : SAVED_NOTICE.live;
}
