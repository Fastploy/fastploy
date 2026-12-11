import appDomainService from "@/server/domains/app-domain.service";
import domainService from "@/server/domains/domain.service";
import { runSteps } from "@/server/utils/pass.utils";
import scheduleService from "./schedule.service";

const JOB_NAME = "app-domain-reconcile";

/** Open pages hear of what changed through live changes. */
class AppDomainReconcilerService {
    configure(): void {
        scheduleService.cancelJob(JOB_NAME);
        // A run past 6 minutes is stuck.
        scheduleService.scheduleJob(JOB_NAME, "* * * * *", () => this.reconcile(), 6 * 60_000);
    }

    private async reconcile() {
        await runSteps({
            "[Domains] The Domains were not reconciled.": () => domainService.reconcile(),
            "[App domains] The App domains were not reconciled.": () => appDomainService.reconcile(),
        });
    }
}

const appDomainReconcilerService = new AppDomainReconcilerService();
export default appDomainReconcilerService;
