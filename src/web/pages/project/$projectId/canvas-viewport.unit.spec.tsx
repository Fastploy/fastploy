import { cleanup, render, renderHook } from "@testing-library/react";

const flow = vi.hoisted(() => ({
    viewport: { x: 0, y: 0, zoom: 1 },
    size: { width: 1400, height: 800 },
    setViewport: vi.fn(),
    nodes: [{ id: "web" }, { id: "gone", hidden: true }],
    getNodesBounds: vi.fn((_nodes: unknown[]) => ({ x: 0, y: 0, width: 400, height: 300 })),
    node: {
        measured: { width: 300, height: 100 },
        internals: { positionAbsolute: { x: 900, y: 300 } },
    },
}));
// React Flow hands out one instance for the canvas's life.
const instance = vi.hoisted(() => ({
    getInternalNode: () => flow.node,
    getViewport: () => flow.viewport,
    setViewport: (...args: unknown[]) => flow.setViewport(...args),
    getNodes: () => flow.nodes,
    getNodesBounds: (nodes: unknown[]) => flow.getNodesBounds(nodes),
}));
vi.mock("@xyflow/react", async (importOriginal) => ({
    getViewportForBounds: (await importOriginal<typeof import("@xyflow/react")>()).getViewportForBounds,
    useNodesInitialized: () => true,
    useReactFlow: () => instance,
    useViewportStore: (select: (state: { width: number; height: number }) => number) => select(flow.size),
}));

import { CanvasFocus, FitToCanvas, useAutoFit } from "./canvas-viewport";
import { canvasFit, fitViewport } from "./project-network-graph.utils";

afterEach(() => {
    cleanup();
    flow.setViewport.mockReset();
    flow.getNodesBounds.mockClear();
    flow.viewport = { x: 0, y: 0, zoom: 1 };
    flow.size = { width: 1400, height: 800 };
});

it("moves the open App into view at once while the canvas is hidden, so it never pans as it appears", () => {
    flow.setViewport.mockResolvedValue(true);

    render(<CanvasFocus appId="web" rightInset={900} shown={false} />);

    expect(flow.setViewport).toHaveBeenCalledExactlyOnceWith(
        { x: 500 / 2 - 1050, y: 400 - 350, zoom: 1 },
        { duration: 0 },
    );
});

it("judges by where a pan under way is headed, so a resize mid-pan keeps the zoom the App is shown at", async () => {
    const pan = Promise.withResolvers<boolean>();
    flow.setViewport.mockReturnValueOnce(pan.promise).mockResolvedValue(true);
    const { rerender } = render(<CanvasFocus appId="web" rightInset={900} shown />);
    const headed = { x: 500 / 2 - 1050, y: 400 - 350, zoom: 1 };
    expect(flow.setViewport).toHaveBeenLastCalledWith(headed, { duration: 400 });

    // Mid-pan the canvas zoomed out to pass over the distance, and has not reached the App yet.
    flow.viewport = { x: -300, y: 40, zoom: 0.95 };
    flow.size = { width: 1390, height: 800 };
    rerender(<CanvasFocus appId="web" rightInset={890} shown />);
    // Where the pan is headed, the App is in view: the pan goes on.
    expect(flow.setViewport).toHaveBeenCalledOnce();

    // A narrower canvas leaves the App out of view where the pan is headed: the next pan keeps its zoom.
    flow.size = { width: 1000, height: 800 };
    rerender(<CanvasFocus appId="web" rightInset={640} shown />);
    expect(flow.setViewport).toHaveBeenLastCalledWith({ x: 360 / 2 - 1050, y: 400 - 350, zoom: 1 }, { duration: 400 });

    // Once the pans ended, the canvas is judged where it is: the user may have zoomed it since.
    pan.resolve(false);
    await new Promise((resolve) => setTimeout(resolve));
    flow.viewport = { x: -800, y: 50, zoom: 0.5 };
    rerender(<CanvasFocus appId="web" rightInset={640} shown={false} />);
    expect(flow.setViewport).toHaveBeenLastCalledWith({ x: 180 - 525, y: 400 - 175, zoom: 0.5 }, { duration: 0 });
});

it("leaves an App in view, or no open App, where it is", () => {
    render(<CanvasFocus appId="web" rightInset={0} shown />);
    render(<CanvasFocus rightInset={900} shown />);
    expect(flow.setViewport).not.toHaveBeenCalled();
});

describe("FitToCanvas", () => {
    const options = canvasFit(0, false);
    const fitted = (size: { width: number; height: number }) => [
        fitViewport({ x: 0, y: 0, width: 400, height: 300 }, size, options),
        { duration: 0 },
    ];

    it("fits the Apps once measured and again whenever the canvas changes size, as the sidebar folds", () => {
        const { result } = renderHook(() => useAutoFit());
        const { rerender } = render(<FitToCanvas fit={options} autoFit={result.current} appOpen={false} />);
        expect(flow.setViewport).toHaveBeenCalledExactlyOnceWith(...fitted(flow.size));
        // Only the shown nodes are fitted.
        expect(flow.getNodesBounds).toHaveBeenCalledWith([{ id: "web" }]);

        rerender(<FitToCanvas fit={options} autoFit={result.current} appOpen={false} />);
        expect(flow.setViewport).toHaveBeenCalledOnce();

        flow.size = { width: 1210, height: 800 };
        rerender(<FitToCanvas fit={options} autoFit={result.current} appOpen={false} />);
        expect(flow.setViewport).toHaveBeenCalledTimes(2);
    });

    it("leaves the canvas where the person panned or zoomed it, until they ask for a fit", () => {
        const { result } = renderHook(() => useAutoFit());
        const autoFit = result.current;
        // A fit or a focus moves the canvas without an event.
        autoFit.onMoveStart(null, flow.viewport);
        const { rerender } = render(<FitToCanvas fit={options} autoFit={autoFit} appOpen={false} />);
        expect(flow.setViewport).toHaveBeenCalledOnce();

        autoFit.onMoveStart(new MouseEvent("wheel"), flow.viewport);
        flow.size = { width: 1000, height: 800 };
        rerender(<FitToCanvas fit={options} autoFit={autoFit} appOpen={false} />);
        expect(flow.setViewport).toHaveBeenCalledOnce();

        autoFit.release();
        flow.size = { width: 1100, height: 800 };
        rerender(<FitToCanvas fit={options} autoFit={autoFit} appOpen={false} />);
        expect(flow.setViewport).toHaveBeenCalledTimes(2);

        autoFit.hold();
        flow.size = { width: 1200, height: 800 };
        rerender(<FitToCanvas fit={options} autoFit={autoFit} appOpen={false} />);
        expect(flow.setViewport).toHaveBeenCalledTimes(2);
    });

    it("leaves an open App to the focus, and fits again once its panel closes", () => {
        const { result } = renderHook(() => useAutoFit());
        const open = canvasFit(520, false);
        const { rerender } = render(<FitToCanvas fit={open} autoFit={result.current} appOpen />);
        flow.size = { width: 1000, height: 800 };
        rerender(<FitToCanvas fit={open} autoFit={result.current} appOpen />);
        expect(flow.setViewport).not.toHaveBeenCalled();

        rerender(<FitToCanvas fit={options} autoFit={result.current} appOpen={false} />);
        expect(flow.setViewport).toHaveBeenCalledExactlyOnceWith(...fitted(flow.size));
    });
});
