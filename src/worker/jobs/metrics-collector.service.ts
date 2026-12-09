import metricsHistoryService from "@/server/metrics/metrics-history.service";
import scheduleService from "./schedule.service";

const MINUTE = 60_000;

/**
 * Records usage history: samples every ready Compute each minute, rolls rows up into coarser resolutions every
 * five minutes, a minute after the collection so the last minute is in, and deletes expired rows every hour.
 */
const JOBS: [name: string, cron: string, job: () => Promise<void>, maxRunMs: number][] = [
    ["metrics-collect", "* * * * *", () => metricsHistoryService.collect(), 2 * MINUTE],
    ["metrics-roll-up", "1-59/5 * * * *", () => metricsHistoryService.rollUp(), 5 * MINUTE],
    ["metrics-prune", "17 * * * *", () => metricsHistoryService.prune(), 30 * MINUTE],
];

class MetricsCollectorService {
    configure(): void {
        for (const [name, cron, job, maxRunMs] of JOBS) {
            scheduleService.cancelJob(name);
            scheduleService.scheduleJob(name, cron, job, maxRunMs);
        }
    }
}

const metricsCollectorService = new MetricsCollectorService();
export default metricsCollectorService;
