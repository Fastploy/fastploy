import exposureScanService from "@/server/compute/exposure-scan.service";
import securityPolicyService from "@/server/compute/security-policy.service";
import serverAccessService from "@/server/compute/server-access.service";
import serverTerminalService from "@/server/compute/server-terminal.service";
import { runSteps } from "@/server/utils/pass.utils";
import scheduleService from "./schedule.service";

const JOB_NAME = "server-exposure-scan";

/**
 * Scans only the few Servers whose scan is due, so a check someone asked for lands within a minute and a large fleet is
 * spread out.
 */
class ServerSecurityMonitorService {
    configure(): void {
        scheduleService.cancelJob(JOB_NAME);
        scheduleService.scheduleJob(JOB_NAME, "* * * * *", () => this.scan(), 10 * 60_000);
    }

    async scan(): Promise<void> {
        await runSteps({
            "[Security] Unconnected terminals were not ended.": () => serverTerminalService.expireUnconnected(),
            "[Security] Expired firewall rules were not deleted.": () => securityPolicyService.deleteExpiredRules(),
            "[Security] Overdue SSH key removals were not ended.": () => serverAccessService.expireRemovals(),
            "[Security] The due Servers were not scanned.": () => exposureScanService.scanDue(),
        });
    }
}

const serverSecurityMonitorService = new ServerSecurityMonitorService();
export default serverSecurityMonitorService;
