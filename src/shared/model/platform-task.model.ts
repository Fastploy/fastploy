import * as z from "zod";

/** The console's cleanup tasks on the control plane itself, which name no Organization. */
const PLATFORM_WIDE_TASKS = ["cleanupOldTmpFiles", "deleteOldAppLogs"] as const;

/** The console's cleanup tasks on one Organization's Compute. */
const ORGANIZATION_TASKS = ["updateRegistry", "purgeRegistryImages"] as const;

export const platformTaskSchema = z.enum([...PLATFORM_WIDE_TASKS, ...ORGANIZATION_TASKS]);

export type PlatformTask = z.infer<typeof platformTaskSchema>;

export function isPlatformWideTask(task: PlatformTask) {
    return (PLATFORM_WIDE_TASKS as readonly string[]).includes(task);
}
