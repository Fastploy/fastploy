import * as z from "zod";
import { defineSignal } from "./notify";

export const backupSchedulesSignal = defineSignal("fastploy_backup_schedules", z.object({}));
