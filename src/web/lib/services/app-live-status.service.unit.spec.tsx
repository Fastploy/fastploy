import { cleanup, render } from "@testing-library/react";
import { StrictMode } from "react";
import { stubEventSource } from "@/__tests__/fake-event-source";
import AppLiveStatusProvider from "@/web/components/custom/app-live-status-provider";
import { appLiveStatusService } from "./app-live-status.service";

const stores = vi.hoisted(() => ({ setAppStatus: vi.fn(), updateAppStatus: vi.fn(), syncStatus: vi.fn() }));
vi.mock("../states/zustand.states", () => ({
    useAppStatus: { getState: () => stores },
    useDeploymentActivity: { getState: () => stores },
}));

describe("App status stream lifecycle", () => {
    beforeEach(() => vi.clearAllMocks());
    afterEach(() => {
        cleanup();
        appLiveStatusService.stop();
        vi.unstubAllGlobals();
    });

    it("keeps one open stream through Strict Mode and closes it on unmount", () => {
        const sources = stubEventSource();
        const view = render(
            <StrictMode>
                <AppLiveStatusProvider />
            </StrictMode>,
        );
        expect(sources.filter((source) => !source.closed)).toHaveLength(1);
        expect(sources[0].url).toBe("/api/deployment-status");
        appLiveStatusService.start();
        expect(sources.filter((source) => !source.closed)).toHaveLength(1);
        view.unmount();
        expect(sources.every((source) => source.closed)).toBe(true);
    });

    it("closes on pagehide and reopens when a cached page is shown again", () => {
        const sources = stubEventSource();
        render(<AppLiveStatusProvider />);
        window.dispatchEvent(new Event("pagehide"));
        expect(sources[0].closed).toBe(true);
        window.dispatchEvent(new Event("pageshow"));
        expect(sources).toHaveLength(2);
        expect(sources[1].closed).toBe(false);
    });

    it("applies snapshots and single status events to both stores", () => {
        const sources = stubEventSource();
        appLiveStatusService.start();
        const status = { appId: "app-1", deploymentId: "deploy-1", deploymentStatus: "DEPLOYING" };
        sources[0].emit([status]);
        expect(stores.setAppStatus).toHaveBeenCalledExactlyOnceWith([status]);
        expect(stores.syncStatus).toHaveBeenLastCalledWith(status);
        sources[0].emit(status);
        expect(stores.updateAppStatus).toHaveBeenCalledExactlyOnceWith(status);
        expect(stores.syncStatus).toHaveBeenCalledTimes(2);
    });
});
