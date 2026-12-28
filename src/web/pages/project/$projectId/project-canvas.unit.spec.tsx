import { CatchNotFound } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi, testMe } from "@/__tests__/api-test-client";
import { createTestApp } from "@/__tests__/app-test.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { keys } from "@/shared/api/keys";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { useDeleteApp } from "@/web/lib/hooks/use-delete-app";
import ProjectCanvas from "./project-canvas";

const mocks = vi.hoisted(() => ({ search: "", overview: vi.fn(), toastError: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }));
let routing = createTestRouter();
vi.mock("@/web/components/breadcrumbs-setter", () => ({ default: () => null }));
vi.mock("./project-overview", () => ({
    default: (props: { environmentName: string; createActions: unknown; appContent: ReactNode }) => {
        mocks.overview(props);
        return (
            <>
                <p>
                    {props.environmentName}
                    {props.createActions ? " with New" : ""}
                    {props.appContent ? " with panel" : ""}
                </p>
                {props.appContent}
            </>
        );
    },
}));
vi.mock("./environment-switcher", () => ({ default: () => null }));
vi.mock("./create-project-actions", () => ({ default: () => null }));

const canvasKey = keys.of(appContracts.getProjectCanvas, {
    params: { projectId: "project-1" },
    query: { environmentId: "production" },
});
const environment = (id: string, name: string) => ({
    id,
    name,
    type: id.toUpperCase(),
    slug: id,
    protected: false,
    deployedAt: null,
    organizationId: "org-1",
    projectId: "project-1",
    computeId: "compute-1",
    createdAt: new Date(0),
    updatedAt: new Date(0),
    compute: { id: "compute-1", name: "EU", status: "READY" },
    appCount: 1,
});
const canvas = (patch: object = {}) => ({
    project: { id: "project-1", name: "Shop", deletionRequested: false },
    environmentId: "production",
    environments: [environment("production", "Production")],
    apps: [createTestApp({ id: "api", projectId: "project-1", environmentId: "production" })],
    connections: [],
    stacks: [],
    pendingChanges: [],
    backups: [],
    githubInstallations: [],
    zeeliVaultLink: null,
    computes: [],
    templates: [],
    ...patch,
});

function renderCanvas(answer: unknown, me = testMe(), route: { environmentId?: string; appId?: string } = {}) {
    const api = createTestApi();
    api.answer(appContracts.getMe, me);
    api.answer(appContracts.getProjectCanvas, answer);
    const path = ["project-1", route.environmentId, route.appId].filter(Boolean).join("/");
    routing = createTestRouter(`/${path}${mocks.search}`);
    render(
        <routing.wrapper>
            <api.wrapper>
                <CatchNotFound fallback={() => <p>Not found</p>}>
                    <ProjectCanvas
                        projectId="project-1"
                        environmentId={route.environmentId}
                        appId={route.appId}
                        appContent={<input aria-label="App name" />}
                    />
                </CatchNotFound>
            </api.wrapper>
        </routing.wrapper>,
    );
    return api;
}

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    mocks.search = "";
});

describe("ProjectCanvas", () => {
    it("shows the Environment the path names, with the New menu for those who create Apps", async () => {
        const api = renderCanvas(
            canvas(),
            testMe({
                admin: false,
                projects: { "project-1": { read: true, createApps: true, deleteApps: false, writeApps: true } },
            }),
            { environmentId: "production" },
        );
        expect(await screen.findByText("Production with New")).toBeTruthy();
        expect(api.calls.find(({ contract }) => contract === appContracts.getProjectCanvas)?.query).toEqual({
            environmentId: "production",
        });
        const [props] = mocks.overview.mock.lastCall ?? [];
        const { environmentSwitcher } = props as { environmentSwitcher: { props: object } };
        expect(environmentSwitcher.props).toMatchObject({ canManage: false, selectedEnvironmentId: "production" });
    });

    it("moves a Project's own path, or an Environment it lacks, to the Environment it shows, keeping the query", async () => {
        mocks.search = "?view=list";
        renderCanvas(canvas());
        await waitFor(() =>
            expect(routing.navigate).toHaveBeenCalledWith(
                expect.objectContaining({ to: "/project-1/production", search: { view: "list" } }),
            ),
        );
        cleanup();
        mocks.search = "";
        renderCanvas(canvas(), testMe(), { environmentId: "gone" });
        await waitFor(() =>
            expect(routing.navigate).toHaveBeenCalledWith(expect.objectContaining({ to: "/project-1/production" })),
        );
    });

    it("opens the App panel only for an App of this Environment", async () => {
        renderCanvas(canvas(), testMe({ admin: false }), { environmentId: "production", appId: "api" });
        expect(await screen.findByText("Production with panel")).toBeTruthy();
    });

    it("drops a stale App from the path, and sends a Project being deleted to the Projects page", async () => {
        mocks.search = "?logs=d-1&view=list";
        renderCanvas(canvas(), testMe(), { environmentId: "production", appId: "gone" });
        await waitFor(() =>
            expect(routing.navigate).toHaveBeenCalledWith(
                expect.objectContaining({ to: "/project-1/production", search: { view: "list" } }),
            ),
        );
        // An old link to a deleted App's logs says why it opened the canvas instead.
        expect(mocks.toastError).toHaveBeenCalledWith("That App isn't here", {
            id: "app-gone:gone",
            description: "It was deleted, or it's in another Environment.",
        });
        cleanup();
        mocks.overview.mockClear();
        mocks.toastError.mockClear();
        mocks.search = "";
        renderCanvas(canvas({ project: { id: "project-1", name: "Shop", deletionRequested: true } }), testMe(), {
            environmentId: "production",
        });
        await waitFor(() =>
            expect(routing.navigate).toHaveBeenCalledWith(expect.objectContaining({ to: "/projects" })),
        );
        expect(mocks.overview).not.toHaveBeenCalled();
        expect(mocks.toastError).not.toHaveBeenCalled();
    });

    it.each([
        ["leaves an App deleted on this page without saying it isn't here", undefined, 0],
        ["says an App isn't here when deleting it on this page was refused", new ApiProblem(409, {}), 1],
    ])("%s", async (_name, answer, toasts) => {
        const shown = [canvas(), canvas({ apps: [] })];
        const api = renderCanvas(() => shown.shift() ?? canvas({ apps: [] }), testMe(), {
            environmentId: "production",
            appId: "api",
        });
        expect(await screen.findByText("Production with panel")).toBeTruthy();
        api.answer(appContracts.deleteApp, answer);
        const { result } = renderHook(() => useDeleteApp(), { wrapper: api.wrapper });
        // The canvas is read again without the App before whoever deleted it can close its panel.
        await act(async () => {
            await result.current("api").catch(() => undefined);
            await api.queryClient.invalidateQueries({ queryKey: canvasKey });
        });
        await waitFor(() =>
            expect(routing.navigate).toHaveBeenCalledWith(expect.objectContaining({ to: "/project-1/production" })),
        );
        expect(mocks.toastError).toHaveBeenCalledTimes(toasts);
    });

    it("reads the canvas again while an App or a Stack is being deleted", async () => {
        const deleting = createTestApp({
            id: "api",
            projectId: "project-1",
            environmentId: "production",
            deletionStatus: "RUNNING",
        });
        const answers = [canvas({ apps: [deleting] }), canvas({ apps: [] })];
        const api = renderCanvas(() => answers.shift() ?? canvas({ apps: [] }), testMe(), {
            environmentId: "production",
        });
        const reads = () => api.calls.filter(({ contract }) => contract === appContracts.getProjectCanvas).length;
        await waitFor(() => expect(reads()).toBe(2), { timeout: 4_000 });
    }, 10_000);

    it.each([500, 401])(
        "keeps the canvas and what was typed in the App panel when a later read fails with %i",
        async (status) => {
            const api = renderCanvas(canvas(), testMe({ admin: false }), { environmentId: "production", appId: "api" });
            const field = await screen.findByRole<HTMLInputElement>("textbox", { name: "App name" });
            fireEvent.change(field, { target: { value: "api-2" } });
            api.answer(appContracts.getProjectCanvas, new ApiProblem(status, {}));
            await act(async () => api.queryClient.invalidateQueries());
            expect(api.queryClient.getQueryCache().find({ queryKey: canvasKey })?.state.status).toBe("error");
            expect(screen.getByRole("textbox", { name: "App name" })).toBe(field);
            expect(field.value).toBe("api-2");
            expect(screen.queryByRole("alert")).toBeNull();
        },
    );

    it("says why a canvas could not be read at first, and reads it again on Try again", async () => {
        const api = renderCanvas(new ApiProblem(500, {}), testMe(), { environmentId: "production" });
        const retry = await screen.findByRole("button", { name: "Try again" });
        api.answer(appContracts.getProjectCanvas, canvas());
        fireEvent.click(retry);
        expect(await screen.findByText(/^Production/)).toBeTruthy();
    });

    it("finds nothing once the Project is gone, even one it showed", async () => {
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const api = renderCanvas(canvas(), testMe(), { environmentId: "production" });
        expect(await screen.findByText(/^Production/)).toBeTruthy();
        api.answer(appContracts.getProjectCanvas, new ApiProblem(404, {}));
        await act(async () => api.queryClient.invalidateQueries());
        expect(await screen.findByText("Not found")).toBeTruthy();
        consoleError.mockRestore();
    });
});
