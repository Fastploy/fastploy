import { cleanup, render, screen } from "@testing-library/react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import StackPage from "./page";
import { createTestStack } from "./stack-test.fixture";

const mocks = vi.hoisted(() => ({ query: { data: undefined as unknown, error: null as unknown } }));
vi.mock("@/web/lib/api/use-api", () => ({ useApiQuery: () => mocks.query }));
vi.mock("@/web/components/breadcrumbs-setter", () => ({ default: () => null }));
vi.mock("./stack-action-buttons", () => ({ default: () => <button type="button">Deploy</button> }));
vi.mock("./stack-tabs", () => ({
    default: ({ stack }: { stack: { name: string } }) => <p>tabs of {stack.name}</p>,
    StackAlerts: () => null,
}));

let routing = createTestRouter();
/** The page for the Stack at the path's Project and Environment, the API answering `data` or `error`. */
function show({ data, error = null, tab }: { data?: unknown; error?: unknown; tab?: string }) {
    mocks.query = { data, error };
    routing = createTestRouter();
    render(<StackPage projectId="project-1" environmentId="env-1" stackId="stack-1" tab={tab} />, {
        wrapper: routing.wrapper,
    });
}

const page = (stack = createTestStack()) => ({
    kind: "file",
    stack,
    projectName: "Shop",
    environmentCount: 2,
    canWrite: true,
    canDelete: false,
});
const redirectedTo = () => routing.navigate.mock.lastCall?.[0];

afterEach(cleanup);

describe("StackPage", () => {
    it("shows the Stack's file, repository and Apps with its tabs", () => {
        const stack = createTestStack();
        show({ data: page(stack) });
        expect(screen.getByRole("heading", { name: "Production · fastploy.yaml" })).toBeTruthy();
        expect(screen.getByText("acme/shop")).toBeTruthy();
        expect(screen.getByText("main")).toBeTruthy();
        expect(screen.getByText("fastploy.yaml")).toBeTruthy();
        expect(screen.getByRole("link", { name: "Open canvas" }).getAttribute("href")).toBe(
            `/${stack.projectId}/${stack.environmentId}`,
        );
        expect(screen.getByText(`${stack.members.length} ${stack.members.length === 1 ? "App" : "Apps"}`)).toBeTruthy();
        expect(screen.getByText("tabs of shop")).toBeTruthy();
        expect(redirectedTo()).toBeUndefined();
    });

    it("counts a single App in the singular", () => {
        const stack = createTestStack();
        show({ data: page({ ...stack, members: stack.members.slice(0, 1) }) });
        expect(screen.getByText("1 App")).toBeTruthy();
    });

    it("waits for the Stack, and says why it could not be read", () => {
        show({});
        expect(screen.queryByText(/tabs of/)).toBeNull();
        expect(screen.queryByRole("alert")).toBeNull();
        cleanup();
        show({ error: new ApiProblem(404, { detail: "Stack not found." }) });
        expect(screen.getByRole("alert").textContent).toContain("Stack not found.");
    });

    it("keeps the Stack on screen when a later read of it fails", () => {
        show({ data: page(), error: new ApiProblem(500, {}) });
        expect(screen.getByText("tabs of shop")).toBeTruthy();
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("moves an unknown tab to the overview", () => {
        show({ data: page(), tab: "nonsense" });
        expect(redirectedTo()).toMatchObject({ to: "/project-1/env-1/stacks/stack-1/overview", replace: true });
    });

    it("moves an imported Compose Stack to its Environment's canvas", () => {
        show({ data: { kind: "imported", projectId: "project-1", environmentId: "env-1" } });
        expect(redirectedTo()).toMatchObject({ to: "/project-1/env-1", replace: true });
    });

    it("moves a path naming another Project or Environment to the Stack's own, on the same tab", () => {
        show({ data: page(createTestStack({ environmentId: "env-2" })), tab: "plan" });
        expect(redirectedTo()).toMatchObject({ to: "/project-1/env-2/stacks/stack-1/plan", replace: true });
    });
});
