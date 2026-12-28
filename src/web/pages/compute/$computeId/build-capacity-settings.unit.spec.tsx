import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import type { ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { computeContracts } from "@/shared/contracts/app/compute";
import { BUILD_RESOURCE_DEFAULTS } from "@/shared/model/build-settings.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import BuildCapacitySettings from "./build-capacity-settings";

beforeEach(() => {
    vi.stubGlobal(
        "ResizeObserver",
        class {
            observe() {}
            unobserve() {}
            disconnect() {}
        },
    );
});

/** The section with the API answering `buildServer` as the saved build Server; it resolves once the form shows. */
async function renderSettings(buildServer: string | null) {
    const api = createTestApi();
    api.answer(computeContracts.getBuildSettings, { ...BUILD_RESOURCE_DEFAULTS, buildServer });
    api.answer(computeContracts.saveBuildSettings, undefined);
    const routing = createTestRouter();
    const wrapper = ({ children }: { children: ReactNode }) => (
        <routing.wrapper>
            <api.wrapper>
                <TooltipProvider>{children}</TooltipProvider>
            </api.wrapper>
        </routing.wrapper>
    );
    render(<BuildCapacitySettings computeId="compute-1" servers={[]} />, { wrapper });
    await screen.findByLabelText("Max memory");
    return { saved: () => api.calls.filter(({ contract }) => contract === computeContracts.saveBuildSettings) };
}

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
});

it("shows memory in GB and CPU in cores, and saves them as MB and millicores", async () => {
    const { saved } = await renderSettings(null);
    expect(screen.getByText("The cores each build is sure to get, and the most it may use.")).toBeTruthy();
    expect(screen.getAllByText("At least")).toHaveLength(2);
    expect(screen.getAllByText("Up to")).toHaveLength(2);
    expect(screen.getAllByText("Automatic").length).toBeGreaterThan(0);
    expect(screen.queryByText("Automatic scheduling")).toBeNull();
    const memoryLimit = screen.getByLabelText("Max memory") as HTMLInputElement;
    const cpuReservation = screen.getByLabelText("Guaranteed CPU") as HTMLInputElement;
    expect([memoryLimit.value, cpuReservation.value]).toEqual(["6", "1"]);

    fireEvent.change(memoryLimit, { target: { value: "8" } });
    fireEvent.change(cpuReservation, { target: { value: "" } });
    expect(cpuReservation.placeholder).toBe("1");
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));

    await waitFor(() =>
        expect(saved()).toEqual([
            expect.objectContaining({
                params: { computeId: "compute-1" },
                body: {
                    memoryLimit: 8192,
                    memoryReservation: 1024,
                    cpuLimit: 4000,
                    cpuReservation: 1000,
                    buildServer: null,
                },
            }),
        ]),
    );
});

it("shows the retired automatic value as Automatic and saves it as no pinned Server", async () => {
    const { saved } = await renderSettings("automatic");
    expect(screen.getAllByText("Automatic").length).toBeGreaterThan(0);
    fireEvent.change(screen.getByLabelText("Max memory"), { target: { value: "8" } });
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saved()[0]?.body).toEqual(expect.objectContaining({ buildServer: null })));
});
