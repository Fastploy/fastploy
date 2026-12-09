const mocks = vi.hoisted(() => ({ scheduleJob: vi.fn(), reconcile: vi.fn() }));
vi.mock("./schedule.service", () => ({ default: { cancelJob: vi.fn(), scheduleJob: mocks.scheduleJob } }));
vi.mock("@/server/domains/certificate.service", () => ({ default: { reconcile: mocks.reconcile } }));

import certificateIssuerService from "./certificate-issuer.service";

async function runJob() {
    const callback = mocks.scheduleJob.mock.lastCall?.[2] as (() => Promise<void>) | undefined;
    await callback?.();
}

describe("CertificateIssuerService", () => {
    beforeEach(() => vi.clearAllMocks());
    afterEach(() => vi.restoreAllMocks());

    it("orders and renews certificates every 5 minutes, and counts a pass past an hour as stuck", async () => {
        certificateIssuerService.configure();
        expect(mocks.scheduleJob).toHaveBeenLastCalledWith(
            "certificate-issue",
            "*/5 * * * *",
            expect.any(Function),
            3_600_000,
        );
        await runJob();
        expect(mocks.reconcile).toHaveBeenCalledOnce();
    });

    it("logs a failed pass and keeps its schedule", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        mocks.reconcile.mockRejectedValue(new Error("database away"));
        certificateIssuerService.configure();
        await runJob();
        expect(warn).toHaveBeenCalledWith("[Certificates] The pass failed", expect.any(Error));
    });
});
