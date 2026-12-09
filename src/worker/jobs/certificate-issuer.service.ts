import certificateService from "@/server/domains/certificate.service";
import scheduleService from "./schedule.service";

const JOB_NAME = "certificate-issue";

class CertificateIssuerService {
    configure(): void {
        scheduleService.cancelJob(JOB_NAME);
        // Each order waits up to 3 minutes for its challenges to reach the nameservers; a pass past an hour is stuck.
        scheduleService.scheduleJob(JOB_NAME, "*/5 * * * *", () => this.reconcile(), 60 * 60_000);
    }

    private async reconcile() {
        try {
            await certificateService.reconcile();
        } catch (error) {
            console.warn("[Certificates] The pass failed", error);
        }
    }
}

const certificateIssuerService = new CertificateIssuerService();
export default certificateIssuerService;
