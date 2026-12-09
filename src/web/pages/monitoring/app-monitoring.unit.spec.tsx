import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { monitoringContracts } from "@/shared/contracts/app/monitoring";
import type { AppMonitoringUsageModel } from "@/shared/model/app-monitoring-usage.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";

vi.mock("@/web/components/custom/app-status-indicator", () => ({ default: () => <span>status</span> }));

import AppResourceMonitoring from "./app-monitoring";
import AppVolumeMonitoring from "./app-volumes-monitoring";

/** The test API's providers inside a router, for components that link or navigate. */
function withRouting(api: ReturnType<typeof createTestApi>) {
    const routing = createTestRouter();
    return ({ children }: { children: ReactNode }) => (
        <routing.wrapper>
            <api.wrapper>{children}</api.wrapper>
        </routing.wrapper>
    );
}

type TestApi = ReturnType<typeof createTestApi>;

const offline = () => new ApiProblem(503, { title: "Compute offline" });

/** Renders a section with the usage route answering `usage` (a value, a problem or a function), once it loaded. */
async function renderUsage(
    ui: ReactElement,
    contract: typeof monitoringContracts.getAppUsage | typeof monitoringContracts.getVolumeUsage,
    usage: unknown,
) {
    const api = createTestApi();
    api.answer(contract, usage);
    render(<TooltipProvider>{ui}</TooltipProvider>, { wrapper: withRouting(api) });
    await screen.findByRole("heading");
    return api;
}

/** What the interval would do: read the section's usage again. */
const poll = (api: TestApi) => act(() => api.queryClient.refetchQueries());

beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(cleanup);

describe("AppResourceMonitoring", () => {
    const app = (appId: string, computeName: string, autoscalingEnabled: boolean): AppMonitoringUsageModel => ({
        computeId: computeName,
        computeName,
        projectId: "project",
        projectName: "Project",
        environmentId: "env",
        environmentName: "Production",
        appName: `App ${appId}`,
        appId,
        cpuUsage: 0.5,
        cpuUsagePercent: 12.345,
        ramUsageBytes: 1024 * 1024,
        currentReplicas: 1,
        replicas: 2,
        autoscalingEnabled,
        autoscalingMinReplicas: 1,
        autoscalingMaxReplicas: 4,
    });

    const renderApps = (usage: unknown, props: { selectedComputeId?: string; unreachable?: string } = {}) =>
        renderUsage(<AppResourceMonitoring {...props} />, monitoringContracts.getAppUsage, usage);

    it("shows usage per App with a Compute column when several Computes are listed", async () => {
        await renderApps([app("a", "One", false), app("b", "Two", true)]);
        expect(screen.getByRole("columnheader", { name: "Compute" })).toBeTruthy();
        const rowA = within(screen.getByText("App a").closest("tr") as HTMLElement);
        expect(rowA.getByText("1/2")).toBeTruthy();
        expect(rowA.getByText("12.3%")).toBeTruthy();
        expect(within(screen.getByText("App b").closest("tr") as HTMLElement).getByText("1 (1–4)")).toBeTruthy();
        expect(screen.getByRole("button", { name: "Open App a" })).toBeTruthy();
    });

    it("hides the Compute column for a selected Compute and refreshes on the interval", async () => {
        let usage = [app("a", "One", false)];
        const api = await renderApps(() => usage, { selectedComputeId: "One" });
        expect(screen.queryByRole("columnheader", { name: "Compute" })).toBeNull();
        expect(api.calls.at(-1)?.query).toEqual({ computeId: "One" });
        usage = [];
        await poll(api);
        expect(await screen.findByText("No Apps on this Compute")).toBeTruthy();
    });

    it("pages more than ten Apps", async () => {
        await renderApps(Array.from({ length: 11 }, (_, index) => app(`${index}`, "One", false)));
        expect(screen.getAllByRole("button", { name: /^Open App \d+$/ })).toHaveLength(10);
        expect(screen.getByText("Page 1 of 2")).toBeTruthy();
    });

    it("reports unavailable usage and keeps retrying when reads fail", async () => {
        const api = await renderApps(offline());
        expect(screen.getByText("Usage unavailable right now")).toBeTruthy();
        await poll(api);
        expect(screen.getByText("Usage unavailable right now")).toBeTruthy();
    });

    it("keeps the last usage with a quiet note when a refresh fails, and clears it once one works", async () => {
        let usage: unknown = [app("a", "One", false)];
        const api = await renderApps(() => usage);
        usage = offline();
        await poll(api);
        expect((await screen.findByRole("status")).textContent).toBe("Couldn't refresh");
        expect(screen.getByText("App a")).toBeTruthy();
        usage = [app("a", "One", false)];
        await poll(api);
        await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    });

    it("says No Apps yet when no Compute is selected", async () => {
        await renderApps([]);
        expect(screen.getByText("No Apps yet")).toBeTruthy();
    });

    it("says the Compute can't be reached instead of claiming there are no Apps", async () => {
        await renderApps([], { unreachable: "Can't reach Edge" });
        expect(screen.getByText("Can't reach Edge")).toBeTruthy();
        expect(screen.queryByText("No Apps yet")).toBeNull();
    });

    it("shows CPU in cores at a readable precision", async () => {
        const { formatCores } = await import("./monitoring.utils");
        expect(formatCores(0.123456)).toBe("0.12 cores");
        expect(formatCores(2)).toBe("2 cores");
        expect(formatCores(0.004)).toBe("under 0.01 cores");
        expect(formatCores(0)).toBe("0 cores");
    });
});

describe("AppVolumeMonitoring", () => {
    const volume = (appId: string, computeName: string, isBaseVolume = true) => ({
        computeId: computeName,
        computeName,
        projectId: "project",
        projectName: "Project",
        environmentId: "env",
        environmentName: "Production",
        appName: `App ${appId}`,
        appId,
        volumeId: `volume-${appId}`,
        mountPath: `/data/${appId}`,
        usedBytes: 1024 * 1024,
        capacityBytes: 4 * 1024 * 1024,
        isBaseVolume,
    });

    const renderVolumes = (usage: unknown, props: { selectedComputeId?: string } = {}) =>
        renderUsage(<AppVolumeMonitoring {...props} />, monitoringContracts.getVolumeUsage, usage);

    it("totals capacity across Volumes and shows the Compute column for several Computes", async () => {
        await renderVolumes([volume("a", "One"), volume("b", "Two")]);
        expect(screen.getByRole("columnheader", { name: "Compute" })).toBeTruthy();
        expect(screen.getByText(/^2 MB of 8 MB used across 2 Volumes$/)).toBeTruthy();
        expect(screen.getAllByText("25%")).toHaveLength(2);
        expect(screen.getByRole("button", { name: "Open App a storage" })).toBeTruthy();
    });

    it("refreshes base Volumes only for the selected Compute", async () => {
        let usage = [] as ReturnType<typeof volume>[];
        const api = await renderVolumes(() => usage, { selectedComputeId: "One" });
        expect(screen.getByText("No Volumes on this Compute")).toBeTruthy();
        usage = [volume("a", "One"), volume("extra", "One", false)];
        await poll(api);
        expect(api.calls.at(-1)?.query).toEqual({ computeId: "One" });
        expect(await screen.findByText(/used across 1 Volume$/)).toBeTruthy();
        expect(screen.queryByRole("columnheader", { name: "Compute" })).toBeNull();
        expect(screen.queryByText("/data/extra")).toBeNull();
    });

    it("pages more than ten Volumes and totals all of them", async () => {
        await renderVolumes(Array.from({ length: 11 }, (_, index) => volume(`${index}`, "One")));
        expect(screen.getAllByText("25%")).toHaveLength(10);
        expect(screen.getByText(/used across 11 Volumes/)).toBeTruthy();
        expect(screen.getByText("Page 1 of 2")).toBeTruthy();
    });

    it("omits the total when nothing is used", async () => {
        await renderVolumes([{ ...volume("a", "One"), usedBytes: 0 }]);
        expect(screen.getByText("0%")).toBeTruthy();
        expect(screen.queryByText(/used across/)).toBeNull();
    });

    it("reports unavailable usage and keeps retrying when reads fail", async () => {
        const api = await renderVolumes(offline());
        expect(screen.getByText("Usage unavailable right now")).toBeTruthy();
        await poll(api);
        expect(screen.getByText("Usage unavailable right now")).toBeTruthy();
    });
});
