import maintenanceService from "@/server/compute/maintenance.service";
import systemUpdateService from "@/server/compute/system-update.service";
import scheduleService from "./schedule.service";

const JOB_NAME = "system-update-runner";

/**
 * One after the other so each sees what the other just started. Every 30 seconds keeps a restart moving; a pass still
 * moving Apps off a Server skips the next turn, so only a pass past two hours counts as stuck.
 */
class SystemUpdateRunnerService {
    configure(): void {
        scheduleService.cancelJob(JOB_NAME);
        scheduleService.scheduleJob(JOB_NAME, "*/30 * * * * *", () => this.run(), 2 * 60 * 60_000);
    }

    async run(): Promise<void> {
        await systemUpdateService.startDueWindows();
        await systemUpdateService.sendRestartNotices();
        await systemUpdateService.advanceRuns();
        await maintenanceService.advance();
    }
}

const systemUpdateRunnerService = new SystemUpdateRunnerService();
export default systemUpdateRunnerService;
