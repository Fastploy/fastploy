import maintenanceService from "@/server/compute/maintenance.service";
import systemUpdateService from "@/server/compute/system-update.service";
import { runSteps } from "@/server/utils/pass.utils";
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
        await runSteps({
            "[SystemUpdates] The due windows did not start.": () => systemUpdateService.startDueWindows(),
            "[SystemUpdates] The restart notices were not sent.": () => systemUpdateService.sendRestartNotices(),
            "[SystemUpdates] The runs did not advance.": () => systemUpdateService.advanceRuns(),
            "[Maintenance] The runs did not advance.": () => maintenanceService.advance(),
        });
    }
}

const systemUpdateRunnerService = new SystemUpdateRunnerService();
export default systemUpdateRunnerService;
