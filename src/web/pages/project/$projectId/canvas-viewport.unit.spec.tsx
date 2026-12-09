import { cleanup, render } from "@testing-library/react";

const flow = vi.hoisted(() => ({
    viewport: { x: 0, y: 0, zoom: 1 },
    size: { width: 1400, height: 800 },
    setViewport: vi.fn(),
    node: {
        measured: { width: 300, height: 100 },
        internals: { positionAbsolute: { x: 900, y: 300 } },
    },
}));
vi.mock("@xyflow/react", () => ({
    useNodesInitialized: () => true,
    useReactFlow: () => ({
        getInternalNode: () => flow.node,
        getViewport: () => flow.viewport,
        setViewport: flow.setViewport,
    }),
    useViewportStore: (select: (state: { width: number; height: number }) => number) => select(flow.size),
}));

import { CanvasFocus } from "./canvas-viewport";

afterEach(() => {
    cleanup();
    flow.setViewport.mockReset();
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
