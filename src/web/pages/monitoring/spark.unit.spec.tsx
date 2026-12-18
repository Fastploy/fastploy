import { render, screen } from "@testing-library/react";
import { Spark } from "./spark";
import { sparkPath } from "./spark.utils";

describe("sparkPath", () => {
    it("draws from zero to the given top across the box", () => {
        expect(sparkPath([0, 50, 100], 100)).toBe("M0.0,28.0L60.0,14.0L120.0,0.0");
    });

    it("fits the values' own spread with a margin, and lays a flat line through the middle", () => {
        expect(sparkPath([10, 20], undefined, true)).toBe("M0.0,24.0L120.0,4.0");
        expect(sparkPath([5, 5], undefined, true)).toBe("M0.0,14.0L120.0,14.0");
    });

    it("keeps a few megabytes' growth on a large disk nearly flat", () => {
        const [, , start, , end] = sparkPath([100_000, 100_003], undefined, true).split(/[ML,]/).map(Number);
        expect(start - end).toBeGreaterThan(0);
        expect(start - end).toBeLessThan(2);
    });

    it("draws a single reading as a dot at the right edge, where the line grows from, and nothing without one", () => {
        expect(sparkPath([5], 10)).toBe("M119.5,14.0L120,14.0");
        expect(sparkPath([5], undefined, true)).toBe("M119.5,14.0L120,14.0");
        expect(sparkPath([])).toBe("");
    });
});

describe("Spark", () => {
    it("names what it draws and takes the tone of a value past its level", () => {
        render(<Spark values={[1, 2]} tone="warn" label="CPU, last hour" />);
        expect(screen.getByRole("img", { name: "CPU, last hour" }).getAttribute("class")).toBe("spark warn");
        expect(document.querySelector("path.area")).toBeNull();
    });

    it("washes the space under the line when asked, and only once there is a line", () => {
        const { container, rerender } = render(<Spark values={[0, 100]} max={100} area label="CPU" />);
        expect(container.querySelector("path.area")?.getAttribute("d")).toBe("M0.0,28.0L120.0,0.0L120,28L0,28Z");
        rerender(<Spark values={[5]} area label="CPU" />);
        expect(container.querySelector("path.area")).toBeNull();
        expect(container.querySelector("path.line")?.getAttribute("class")).toBe("line first");
    });
});
