import { render } from "@testing-library/react";
import { ProjectRedirect } from "./project-redirect";

const navigations = vi.hoisted(() => [] as unknown[]);
vi.mock("@tanstack/react-router", () => ({
    // Like the router's own, this navigates on every render.
    Navigate: (props: unknown) => {
        navigations.push(props);
        return null;
    },
}));

describe("a redirect", () => {
    beforeEach(() => navigations.splice(0));

    it("navigates once, though the page around it renders again while the next one loads", () => {
        const { rerender } = render(<ProjectRedirect href="/p-1/e-1/a-1?logs=d-1" />);
        rerender(<ProjectRedirect href="/p-1/e-1/a-1?logs=d-1" />);
        rerender(<ProjectRedirect href="/p-1/e-1/a-1?logs=d-1" />);
        expect(navigations).toEqual([{ to: "/p-1/e-1/a-1", search: { logs: "d-1" }, replace: true }]);
    });

    it("navigates again for another URL", () => {
        const { rerender } = render(<ProjectRedirect href="/projects" />);
        rerender(<ProjectRedirect href="/settings/account" />);
        expect(navigations).toHaveLength(2);
    });
});
