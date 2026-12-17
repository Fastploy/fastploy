import { renderHook } from "@testing-library/react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { useInProject, useIsCanvasRoute } from "./use-project-route";

const canvasAt = (url: string) => {
    const { wrapper } = createTestRouter(url);
    return renderHook(() => useIsCanvasRoute(), { wrapper }).result.current;
};

describe("useIsCanvasRoute", () => {
    it("knows the canvas from a bare Project path, an Environment and an App in its panel, and no other page", () => {
        expect(canvasAt("/0b6f4c1e-5d2a-4f7e-9c3b-2a1d8e7f6c5b")).toBe(true);
        // A lone segment that is no Project's id is a page that does not exist, not a canvas.
        expect(canvasAt("/project")).toBe(false);
        expect(canvasAt("/no-such-page")).toBe(false);
        expect(canvasAt("/project/env")).toBe(true);
        expect(canvasAt("/project/env/app/settings")).toBe(true);
        expect(canvasAt("/project/env/stacks/stack")).toBe(false);
        expect(canvasAt("/settings/account")).toBe(false);
        expect(canvasAt("/compute/server")).toBe(false);
    });
});

describe("useInProject", () => {
    const inProjectAt = (url: string) => {
        const { wrapper } = createTestRouter(url);
        return renderHook(() => useInProject(), { wrapper }).result.current;
    };

    it("is inside a Project on its canvas and its stacks, and not on a page that does not exist", () => {
        expect(inProjectAt("/0b6f4c1e-5d2a-4f7e-9c3b-2a1d8e7f6c5b")).toBe(true);
        expect(inProjectAt("/project/env/stacks/stack")).toBe(true);
        expect(inProjectAt("/no-such-page")).toBe(false);
        expect(inProjectAt("/settings/account")).toBe(false);
    });
});
