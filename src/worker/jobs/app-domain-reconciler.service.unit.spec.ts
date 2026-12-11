const mocks = vi.hoisted(() => ({
    scheduleJob: vi.fn(),
    reconcileDomains: vi.fn(),
    reconcileAppDomains: vi.fn(),
}));
vi.mock("./schedule.service", () => ({ default: { cancelJob: vi.fn(), scheduleJob: mocks.scheduleJob } }));
vi.mock("@/server/domains/domain.service", () => ({ default: { reconcile: mocks.reconcileDomains } }));
vi.mock("@/server/domains/app-domain.service", () => ({ default: { reconcile: mocks.reconcileAppDomains } }));

import appDomainReconcilerService from "./app-domain-reconciler.service";

async function runJob() {
    appDomainReconcilerService.configure();
    const callback = mocks.scheduleJob.mock.lastCall?.[2] as () => Promise<void>;
    await callback();
}

describe("AppDomainReconcilerService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(console, "error").mockImplementation(() => undefined);
    });
    afterEach(() => vi.restoreAllMocks());

    it("runs every minute and counts as stuck past 6 minutes", () => {
        appDomainReconcilerService.configure();
        expect(mocks.scheduleJob).toHaveBeenLastCalledWith(
            "app-domain-reconcile",
            "* * * * *",
            expect.any(Function),
            360_000,
        );
    });

    it("verifies pending domains before syncing App domains", async () => {
        await runJob();

        expect(mocks.reconcileDomains.mock.invocationCallOrder[0]).toBeLessThan(
            mocks.reconcileAppDomains.mock.invocationCallOrder[0] ?? 0,
        );
        expect(mocks.reconcileAppDomains).toHaveBeenCalledOnce();
        expect(console.error).not.toHaveBeenCalled();
    });

    it("syncs the App domains when the Domains failed", async () => {
        mocks.reconcileDomains.mockRejectedValueOnce(new Error("Cloudflare down"));

        await runJob();

        expect(console.error).toHaveBeenCalledWith(
            expect.stringContaining("The Domains were not reconciled."),
            new Error("Cloudflare down"),
        );
        expect(mocks.reconcileAppDomains).toHaveBeenCalledOnce();
    });
});
