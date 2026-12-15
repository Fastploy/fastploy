import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { FoldedSettings, settingRoute, settingsWrapper } from "@/__tests__/app-settings-test.utils";
import { createTestApp } from "@/__tests__/app-test.utils";
import { renderManaged } from "@/__tests__/managed-file-test.utils";
import { appContracts } from "@/shared/contracts/app";
import {
    CPU_MARKS,
    MEMORY_MARKS,
    shortCores,
    shortMegabytes,
    sliderMarks,
} from "@/web/components/custom/resource-slider.utils";
import { SettingsFormGroup } from "@/web/components/custom/settings-form-group";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import GeneralAppResourceLimits from "./app-resource-limits";

const saveGeneralAppResourceLimits = vi.fn();
let api = createTestApi();
beforeEach(() => {
    api = createTestApi();
    api.answer(appContracts.saveAppResourceLimits, settingRoute(saveGeneralAppResourceLimits));
});

vi.mock("./use-resource-suggestions", () => ({ useResourceSuggestions: () => ({ suggestedMemoryMb: 300 }) }));
vi.mock("../deploy-now", () => ({ deployNowAction: () => undefined }));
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
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
});

describe("slider marks", () => {
    it("starts with None and keeps a value off the marks as a mark of its own, in order", () => {
        expect(sliderMarks(CPU_MARKS, 300, null, undefined, 500)).toEqual([
            null,
            250,
            300,
            500,
            1000,
            2000,
            4000,
            8000,
        ]);
        expect(sliderMarks(MEMORY_MARKS)).toEqual([null, ...MEMORY_MARKS]);
    });
    it("labels ticks in cores and short sizes", () => {
        expect(CPU_MARKS.map(shortCores)).toEqual(["0.25", "0.5", "1", "2", "4", "8"]);
        expect(MEMORY_MARKS.map(shortMegabytes)).toEqual(["256M", "512M", "1G", "2G", "4G", "8G", "16G"]);
        expect(shortMegabytes(1_536)).toBe("1.5G");
    });
});

const renderLimits = (
    app = createTestApp({ cpuReservation: 300, memoryReservation: null, replicas: 2 }),
    { serverCount = 2, folded = false } = {},
) =>
    render(
        folded ? (
            <FoldedSettings>
                <GeneralAppResourceLimits app={app} readonly={false} serverCount={serverCount} />
            </FoldedSettings>
        ) : (
            <GeneralAppResourceLimits app={app} readonly={false} serverCount={serverCount} />
        ),
        { wrapper: settingsWrapper(api) },
    );

it("moves CPU between marks without losing the saved value, and keeps stored units", async () => {
    saveGeneralAppResourceLimits.mockResolvedValue({ status: "success" });
    renderLimits();
    const cpu = screen.getByRole("slider", { name: "CPU" });
    expect(cpu.getAttribute("aria-valuetext")).toBe("0.3 CPU");
    fireEvent.change(cpu, { target: { value: "4" } });
    expect(cpu.getAttribute("aria-valuetext")).toBe("1 CPU");
    expect(screen.getByRole("slider", { name: "Memory" }).getAttribute("aria-valuetext")).toBe("None");
    fireEvent.click(screen.getByRole("button", { name: /Use 300 MB/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() =>
        expect(saveGeneralAppResourceLimits).toHaveBeenCalledWith(
            expect.objectContaining({ cpuReservation: 1000, memoryReservation: 300, replicas: 2 }),
            "demo-app",
        ),
    );
});

it("shows replicas for an App and only CPU and memory for a database", () => {
    const { unmount } = renderLimits();
    expect(screen.getByRole("heading", { name: "Scale" })).toBeTruthy();
    expect(screen.getByLabelText("Replicas")).toBeTruthy();
    expect(screen.getByRole("slider", { name: "CPU" })).toBeTruthy();
    unmount();
    renderLimits(createTestApp({ appType: "POSTGRES" }));
    expect(screen.queryByLabelText("Replicas")).toBeNull();
    expect(screen.queryByRole("radio", { name: "Autoscale" })).toBeNull();
    expect(screen.getByRole("slider", { name: "Memory" })).toBeTruthy();
});

it("switches between a fixed count and autoscaling", () => {
    renderLimits();
    expect(screen.getByLabelText("Replicas")).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "Autoscale" }));
    expect(screen.queryByLabelText("Replicas")).toBeNull();
    expect(screen.getByLabelText("Min replicas")).toBeTruthy();
    expect(screen.getByLabelText("CPU target (%)")).toBeTruthy();
});

it("says beside the CPU that Autoscale needs a reservation, and saves nothing until it has one", async () => {
    renderLimits(createTestApp({ cpuReservation: null, replicas: 2 }));
    fireEvent.click(screen.getByRole("radio", { name: "Autoscale" }));
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    expect(
        await screen.findByText(
            "Autoscaling needs a CPU reservation: its CPU target is a share of the CPU each Replica reserves.",
        ),
    ).toBeTruthy();
    expect(saveGeneralAppResourceLimits).not.toHaveBeenCalled();
});

it("keeps the cap among the rare settings until the App has one", () => {
    const { unmount } = renderLimits(undefined, { folded: true });
    expect(screen.queryByLabelText("CPU cap (cores)")).toBeNull();
    unmount();
    renderLimits(createTestApp({ memoryLimit: 512 }), { folded: true });
    expect(screen.getByLabelText("Memory cap")).toBeTruthy();
});

it("offers Replica placement only on a Compute of several Servers, or once it is set", () => {
    const { unmount } = renderLimits(undefined, { serverCount: 1 });
    expect(screen.queryByText("Replica placement")).toBeNull();
    unmount();
    const several = renderLimits(undefined, { serverCount: 2 });
    expect(screen.getByText("Replica placement")).toBeTruthy();
    several.unmount();
    renderLimits(createTestApp({ availabilityMode: "REQUIRE_SPREADING" }), { serverCount: 1 });
    expect(screen.getByText("Replica placement")).toBeTruthy();
});

it("marks what fastploy.yaml sets and keeps it editable", () => {
    renderManaged(
        <GeneralAppResourceLimits
            app={createTestApp({ appType: "POSTGRES", memoryLimit: 512 })}
            readonly={false}
            serverCount={1}
        />,
        ["memoryLimit"],
        { wrapper: settingsWrapper(api) },
    );
    expect(screen.getByLabelText(/^Memory cap/).hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("slider", { name: "Memory" }).hasAttribute("disabled")).toBe(false);
    expect(screen.getAllByLabelText("In fastploy.yaml")).toHaveLength(1);
});

it("keeps an edit and the Save bar's count when another saved value changes underneath it", async () => {
    const inGroup = (app: ReturnType<typeof createTestApp>) => (
        <TooltipProvider>
            <SettingsFormGroup>
                <GeneralAppResourceLimits app={app} readonly={false} serverCount={1} />
            </SettingsFormGroup>
        </TooltipProvider>
    );
    const { rerender } = render(inGroup(createTestApp({ replicas: 2, cpuReservation: null })), {
        wrapper: settingsWrapper(api),
    });
    fireEvent.change(screen.getByLabelText("Replicas"), { target: { value: "3" } });
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("1 unsaved change"));

    rerender(inGroup(createTestApp({ replicas: 2, cpuReservation: 300 })));

    expect((screen.getByLabelText("Replicas") as HTMLInputElement).value).toBe("3");
    expect(screen.getByRole("slider", { name: "CPU" }).getAttribute("aria-valuetext")).toBe("0.3 CPU");
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("1 unsaved change"));
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
});

it("follows a discard from Review that comes after its own save of the same field", async () => {
    const save = Promise.withResolvers<{ status: "success" }>();
    saveGeneralAppResourceLimits.mockReturnValue(save.promise);
    const { rerender } = renderLimits(createTestApp({ replicas: 1 }));
    const replicas = () => (screen.getByLabelText("Replicas") as HTMLInputElement).value;
    fireEvent.change(screen.getByLabelText("Replicas"), { target: { value: "2" } });
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saveGeneralAppResourceLimits).toHaveBeenCalled());
    // While the save runs, its button shows a spinner instead of "Save changes"; the footer stays until it is done.
    expect(screen.getByRole("button", { name: "Discard" })).toBeTruthy();
    save.resolve({ status: "success" });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Discard" })).toBeNull());
    const show = (app: ReturnType<typeof createTestApp>) =>
        rerender(<GeneralAppResourceLimits app={app} readonly={false} serverCount={2} />);
    // The refresh after the save, then Review's Discard puts the deployed value back.
    show(createTestApp({ replicas: 2 }));
    expect(replicas()).toBe("2");
    // The save settles through the API client before Review's Discard arrives, as a refresh is slower than it.
    await act(async () => undefined);
    show(createTestApp({ replicas: 1 }));

    expect(replicas()).toBe("1");
});

it("shows the saved replicas again once a staged change to them is discarded", () => {
    const { rerender } = renderLimits(createTestApp({ replicas: 2 }));
    expect((screen.getByLabelText("Replicas") as HTMLInputElement).value).toBe("2");

    rerender(<GeneralAppResourceLimits app={createTestApp({ replicas: 1 })} readonly={false} serverCount={2} />);

    expect((screen.getByLabelText("Replicas") as HTMLInputElement).value).toBe("1");
});
