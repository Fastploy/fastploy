import { cleanup, render, screen } from "@testing-library/react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import EnvironmentPage from "./page";

vi.mock("../app/$appId/app-content", () => ({
    default: ({ appId }: { appId: string }) => <span>settings of {appId}</span>,
}));
vi.mock("./project-canvas", () => ({
    default: (props: { projectId: string; environmentId?: string; appContent?: React.ReactNode }) => (
        <p>
            canvas of {props.projectId} in {props.environmentId ?? "its default Environment"}
            {props.appContent}
        </p>
    ),
}));

afterEach(cleanup);

const renderAt = (url: string) => render(<EnvironmentPage />, { wrapper: createTestRouter(url).wrapper });

describe("EnvironmentPage", () => {
    it("hands the canvas its Project and the Environment the path names, with no panel until an App is named", () => {
        renderAt("/project-1/production");
        expect(screen.getByText("canvas of project-1 in production")).toBeTruthy();
        expect(screen.queryByText(/settings of/)).toBeNull();
    });

    it("leaves the Environment to the canvas on a Project's own path", () => {
        renderAt("/project-1");
        expect(screen.getByText("canvas of project-1 in its default Environment")).toBeTruthy();
    });

    it("hands the canvas the named App's panel, which the canvas shows only for an App it lists", () => {
        renderAt("/project-1/production/api/settings");
        expect(screen.getByText("settings of api")).toBeTruthy();
    });

    it("opens an App in the canvas's panel on a phone too, never on a page of its own", () => {
        const matchMedia = vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
        vi.stubGlobal("matchMedia", matchMedia);
        try {
            renderAt("/project-1/production/api?view=full");
            expect(screen.getByText("canvas of project-1 in production")).toBeTruthy();
            expect(screen.getByText("settings of api")).toBeTruthy();
        } finally {
            vi.unstubAllGlobals();
        }
    });
});
