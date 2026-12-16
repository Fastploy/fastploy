import { renderHook } from "@testing-library/react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { useIsCanvasRoute } from "./use-project-route";

const canvasAt = (url: string) => {
    const { wrapper } = createTestRouter(url);
    return renderHook(() => useIsCanvasRoute(), { wrapper }).result.current;
};

describe("useIsCanvasRoute", () => {
    it("knows the canvas from a bare Project path, an Environment and an App in its panel, and no other page", () => {
        expect(canvasAt("/project")).toBe(true);
        expect(canvasAt("/project/env")).toBe(true);
        expect(canvasAt("/project/env/app/settings")).toBe(true);
        expect(canvasAt("/project/env/stacks/stack")).toBe(false);
        expect(canvasAt("/settings/account")).toBe(false);
        expect(canvasAt("/compute/server")).toBe(false);
    });
});
