import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ReactFlowProvider, useReactFlowStoreApi } from "@xyflow/react";
import type { ComponentProps } from "react";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { GraphControls } from "./graph-controls";

const flow = vi.hoisted(() => ({ zoomIn: vi.fn(), zoomOut: vi.fn(), fitView: vi.fn() }));
vi.mock("@xyflow/react", async (original) => ({
    ...(await original<typeof import("@xyflow/react")>()),
    useReactFlow: () => flow,
}));

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

let store: ReturnType<typeof useReactFlowStoreApi> | undefined;
function CaptureStore() {
    store = useReactFlowStoreApi();
    return null;
}

function renderControls(props: ComponentProps<typeof GraphControls> = {}) {
    return render(
        <ReactFlowProvider>
            <TooltipProvider>
                <CaptureStore />
                <GraphControls {...props} />
            </TooltipProvider>
        </ReactFlowProvider>,
    );
}

it("offers only view and lock controls without tidy or legend", () => {
    renderControls();
    for (const name of ["Zoom in", "Zoom out", "Fit to screen", "Lock canvas"]) {
        expect(screen.getByRole("button", { name })).toBeTruthy();
    }
    expect(screen.queryByRole("button", { name: "Tidy up layout" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Shortcuts and key" })).toBeNull();
});

it("locks and unlocks canvas interaction", () => {
    renderControls();
    const lock = screen.getByRole("button", { name: "Lock canvas" });
    expect(lock.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(lock);
    expect(store?.optionsStore.getState()).toMatchObject({
        nodesDraggable: false,
        nodesConnectable: false,
        elementsSelectable: false,
    });
    const unlock = screen.getByRole("button", { name: "Unlock canvas" });
    expect(unlock.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(unlock);
    expect(store?.optionsStore.getState()).toMatchObject({ nodesDraggable: true, elementsSelectable: true });
});

it("disables zooming past the zoom limits", () => {
    renderControls();
    act(() => store?.viewportStore.setState({ transform: [0, 0, store.optionsStore.getState().maxZoom] }));
    expect((screen.getByRole("button", { name: "Zoom in" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Zoom out" }) as HTMLButtonElement).disabled).toBe(false);
    act(() => store?.viewportStore.setState({ transform: [0, 0, store.optionsStore.getState().minZoom] }));
    expect((screen.getByRole("button", { name: "Zoom out" }) as HTMLButtonElement).disabled).toBe(true);
});

it("runs tidy and opens the legend when a canvas provides them", () => {
    const onTidy = vi.fn();
    renderControls({ onTidy, legend: <p>Arrows show traffic</p> });
    fireEvent.click(screen.getByRole("button", { name: "Tidy up layout" }));
    expect(onTidy).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Shortcuts and key" }));
    expect(screen.getByText("Arrows show traffic")).toBeTruthy();
});

it("zooms with + and -, and fits with 0, but not while someone types", () => {
    renderControls();
    fireEvent.keyDown(window, { key: "+" });
    fireEvent.keyDown(window, { key: "-" });
    fireEvent.keyDown(window, { key: "0" });
    expect(flow.zoomIn).toHaveBeenCalledTimes(1);
    expect(flow.zoomOut).toHaveBeenCalledTimes(1);
    expect(flow.fitView).toHaveBeenCalledTimes(1);

    const field = document.createElement("input");
    document.body.append(field);
    fireEvent.keyDown(field, { key: "+" });
    fireEvent.keyDown(window, { key: "+", metaKey: true });
    expect(flow.zoomIn).toHaveBeenCalledTimes(1);
    field.remove();
});
