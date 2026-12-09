import alertDeliveryService from "@/server/alerts/alert-delivery.service";
import alertDetectionService from "@/server/alerts/alert-detection.service";
import usageAlertService from "@/server/alerts/usage-alert.service";
import appJobRunService from "@/server/jobs/app-job-run.service";
import scheduleService from "./schedule.service";

const MINUTE = 60_000;

/** Checks that read a Compute run less often. */
class AlertMonitorService {
    configure(): void {
        this.schedule(
            "alerts-check",
            "* * * * *",
            async () => {
                await alertDetectionService.checkRecords();
                await alertDeliveryService.sendDue();
            },
            5 * MINUTE,
        );
        this.schedule("alerts-volumes", "*/15 * * * *", () => alertDetectionService.checkVolumes(), 15 * MINUTE);
        this.schedule("job-runs", "15 * * * * *", () => appJobRunService.sweep(), 5 * MINUTE);
        // Half a minute after usage history records the last minute.
        this.schedule("alerts-usage", "30 * * * * *", () => usageAlertService.check(), 2 * MINUTE);
    }

    private schedule(name: string, cron: string, job: () => Promise<void>, maxRunMs: number): void {
        scheduleService.cancelJob(name);
        scheduleService.scheduleJob(name, cron, job, maxRunMs);
    }
}

const alertMonitorService = new AlertMonitorService();
export default alertMonitorService;
