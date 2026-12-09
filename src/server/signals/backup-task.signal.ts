import * as z from "zod";
import { defineSignal } from "./notify";

/** The worker's minute tick reads every open task again, so a lost signal only delays it. */
export const backupTaskSignal = defineSignal("fastploy_backup_task", z.object({ taskId: z.string().min(1).max(100) }));
