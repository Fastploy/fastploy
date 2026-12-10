import * as z from "zod";
import { defineSignal } from "./notify";

/**
 * A task of a Backup, a Test restore, a restore or a PostgreSQL upgrade ended. The worker's jobs read every open task
 * again, so a lost signal only delays it.
 */
export const backupTaskSignal = defineSignal("fastploy_backup_task", z.object({ taskId: z.string().min(1).max(100) }));
