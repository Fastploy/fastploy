import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ReactFlowProvider, useReactFlowStoreApi } from "@xyflow/react";
import type { ComponentProps } from "react";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { GraphControls } from "./graph-controls";

const flow = vi.hoisted(() => ({ zoomIn: vi.fn(), zoomOut: vi.fn(), zoomTo: vi.fn(), fitView: vi.fn() }));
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

it("offers the zoom bar, the lock and the legend, and no tidy unless the canvas has one", () => {
    renderControls();
    for (const name of ["Zoom in", "Zoom out", "Fit everything", "Lock layout"]) {
        expect(screen.getByRole("button", { name })).toBeTruthy();
    }
    expect(screen.getByRole("button", { name: "Zoom 100%, reset to 100%" })).toBeTruthy();
    expect(screen.getByText("Public traffic")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Tidy layout" })).toBeNull();
});

it("locks and unlocks canvas interaction", () => {
    renderControls();
    const lock = screen.getByRole("button", { name: "Lock layout" });
    expect(lock.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(lock);
    expect(store?.optionsStore.getState()).toMatchObject({
        nodesDraggable: false,
        nodesConnectable: false,
        elementsSelectable: false,
    });
    const unlock = screen.getByRole("button", { name: "Unlock layout" });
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

it("runs tidy and puts the page's own tools in the dock before it", () => {
    const onTidy = vi.fn();
    renderControls({ onTidy, dock: <button type="button">New</button> });
    fireEvent.click(screen.getByRole("button", { name: "Tidy layout" }));
    expect(onTidy).toHaveBeenCalledOnce();
    const dock = screen.getByRole("toolbar", { name: "Canvas tools" });
    expect(
        [...dock.querySelectorAll("button")].map((button) => button.textContent || button.getAttribute("aria-label")),
    ).toEqual(["New", "Tidy layout", "Lock layout"]);
});

it("resets the zoom to 100% from its value", () => {
    renderControls();
    fireEvent.click(screen.getByRole("button", { name: /reset to 100%/ }));
    expect(flow.zoomTo).toHaveBeenCalledWith(1, { duration: 200 });
});

it("zooms with + and -, and fits with F or 0, but not while someone types", () => {
    renderControls();
    fireEvent.keyDown(window, { key: "+" });
    fireEvent.keyDown(window, { key: "-" });
    fireEvent.keyDown(window, { key: "0" });
    fireEvent.keyDown(window, { key: "f" });
    expect(flow.zoomIn).toHaveBeenCalledTimes(1);
    expect(flow.zoomOut).toHaveBeenCalledTimes(1);
    expect(flow.fitView).toHaveBeenCalledTimes(2);

    const field = document.createElement("input");
    document.body.append(field);
    fireEvent.keyDown(field, { key: "+" });
    fireEvent.keyDown(window, { key: "+", metaKey: true });
    expect(flow.zoomIn).toHaveBeenCalledTimes(1);
    field.remove();
});

it("fits the page's own way when the page has one, with F as with the button", () => {
    const fitCanvas = vi.fn();
    renderControls({ fitCanvas });
    fireEvent.click(screen.getByRole("button", { name: "Fit everything" }));
    fireEvent.keyDown(window, { key: "f" });
    expect(fitCanvas).toHaveBeenCalledTimes(2);
    expect(fitCanvas).toHaveBeenCalledWith(400);
    expect(flow.fitView).not.toHaveBeenCalled();
});

it("tells the canvas of each zoom the person chose, and of a fit they asked for before it fits", () => {
    const onZoom = vi.fn();
    const onFit = vi.fn(() => expect(flow.fitView).not.toHaveBeenCalled());
    renderControls({ onZoom, onFit });
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
    fireEvent.click(screen.getByRole("button", { name: /reset to 100%/ }));
    fireEvent.keyDown(window, { key: "+" });
    expect(onZoom).toHaveBeenCalledTimes(4);
    expect(onFit).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Fit everything" }));
    expect(onFit).toHaveBeenCalledOnce();
    expect(flow.fitView).toHaveBeenCalledOnce();
    expect(onZoom).toHaveBeenCalledTimes(4);
});
