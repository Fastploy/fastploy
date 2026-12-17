import { act, render as baseRender, cleanup, fireEvent, screen } from "@testing-library/react";
import type { ComponentType, ReactElement, ReactNode } from "react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import StackTabs, { StackAlerts } from "./stack-tabs";
import { createTestStack } from "./stack-test.fixture";

let routing = createTestRouter();
/** Renders inside a test router, as links and navigation hooks need, around the spec's own wrapper if it gives one. */
function render(ui: ReactElement, options: { wrapper?: ComponentType<{ children: ReactNode }> } = {}) {
    routing = createTestRouter();
    const Inner = options.wrapper;
    return baseRender(ui, {
        wrapper: ({ children }) => (
            <routing.wrapper>
                <TooltipProvider>{Inner ? <Inner>{children}</Inner> : children}</TooltipProvider>
            </routing.wrapper>
        ),
    });
}

const mocks = vi.hoisted(() => ({
    tab: "overview",
    retry: vi.fn(),
    deployMode: vi.fn(),
    previews: vi.fn(),
}));
vi.mock("@/web/lib/hooks/use-tab-navigation", () => ({ useTabNavigation: () => [mocks.tab, vi.fn()] }));
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: { fromMutation: (run: () => Promise<unknown>) => run().catch(() => undefined) },
}));
vi.mock("@/web/components/custom/compose-editor", () => ({
    ComposeEditor: ({ value }: { value: string }) => <pre>{value}</pre>,
}));
type Input = { params: { stackId: string; deploymentId: string }; body: { automatic: boolean; enabled: boolean } };
/** Each change goes through the API; the fakes take what the request names. */
const GB = 1024 ** 3;
vi.mock("@/web/lib/api/use-api", () => ({
    // How full each Volume is, as the Compute last reported it.
    useApiQuery: () => ({
        data: [
            { appId: "app-db", volumeId: "volume-db", isBaseVolume: true, usedBytes: 4.2 * GB, capacityBytes: 20 * GB },
            { appId: "app-db", volumeId: "volume-wal", isBaseVolume: true, usedBytes: 1 * GB, capacityBytes: 5 * GB },
        ],
    }),
    useApiMutation: ({ path }: { path: string }) => ({
        mutateAsync: async ({ params, body }: Input) => {
            if (path.endsWith("/retry")) return mocks.retry(params.deploymentId);
            if (path.endsWith("/deploy-mode")) return mocks.deployMode(params.stackId, body.automatic);
            return mocks.previews(params.stackId, body.enabled);
        },
    }),
}));
vi.mock("./stack-plan", () => ({ default: () => <p>plan view</p> }));

const show = (tab: string, stack = createTestStack(), canWrite = true) => {
    mocks.tab = tab;
    return render(<StackTabs stack={stack} canWrite={canWrite} />);
};

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

describe("StackTabs", () => {
    it("lists each service with its Replicas, domain and commit, or a database's engine and Volume, and its state", () => {
        act(() =>
            useAppStatus.getState().setAppStatus([
                {
                    appId: "app-web",
                    appName: "web",
                    projectId: "project-1",
                    projectName: "Shop",
                    environmentId: "env-1",
                    deploymentStatus: "ERROR",
                    hasDeployment: true,
                    replicas: 3,
                    readyReplicas: 3,
                },
            ]),
        );
        show(
            "overview",
            createTestStack({
                members: createTestStack().members.map((member) =>
                    member.serviceName === "web"
                        ? {
                              ...member,
                              overriddenFields: ["replicas"],
                              overrides: [{ key: "replicas", dashboard: "3", file: "2" }],
                          }
                        : member,
                ),
            }),
        );
        const web = screen.getByText("web").closest("a") as HTMLElement;
        expect(web.getAttribute("href")).toBe("/project-1/env-1/app-web");
        expect(web.textContent).toContain("3 Replicas · shop.example.com · a3f9c21");
        expect(web.textContent).toContain("Drifted");
        expect(web.textContent).toContain("Last deploy failed");
        expect(screen.getByText("db").closest("a")?.textContent).toContain(
            "PostgreSQL 18 · Volume pg-data (4.2 of 20 GB)",
        );
        expect(
            screen.queryByText("Changing one opens a pull request to fastploy.yaml or keeps an override."),
        ).toBeNull();
        expect(screen.getByRole("button", { name: "More information" })).toBeTruthy();
    });

    it("names each of a database's Volumes with how full that one is, or its size before a report", () => {
        const [web, db] = createTestStack().members;
        const volumes = [
            { id: "volume-db", name: "pg-data", size: 20_480 },
            { id: "volume-wal", name: "pg-wal", size: 5120 },
            { id: "volume-new", name: "pg-tmp", size: 1024 },
        ];
        show("overview", createTestStack({ members: [web, { ...db, volumes }] }));
        expect(screen.getByText("db").closest("a")?.textContent).toContain(
            "PostgreSQL 18 · Volume pg-data (4.2 of 20 GB) · Volume pg-wal (1 of 5 GB) · Volume pg-tmp (1 GB)",
        );
    });

    it("says nothing is applied yet for a Stack without services", () => {
        show("overview", createTestStack({ members: [] }));
        expect(screen.getByText("Nothing deployed yet")).toBeTruthy();
    });

    it("shows the plan, the file for people who can change it, and hides it from others", () => {
        show("plan");
        expect(screen.getByText("plan view")).toBeTruthy();
        cleanup();
        show("file");
        expect(screen.getByText(/web: \{ port: 3000 \}/)).toBeTruthy();
        expect(screen.getByText(/commit 0123456\b/)).toBeTruthy();
        cleanup();
        show("file", createTestStack({ fileText: undefined }), false);
        expect(screen.getByText("Only people who can edit these Apps see the file")).toBeTruthy();
    });

    it("lists deployments and retries a failed one", async () => {
        const failed = createTestStack({
            deployments: [
                { ...createTestStack().deployments[0], status: "ERROR", errorMessage: "db failed\npods are forbidden" },
            ],
        });
        show("deployments", failed);
        expect(screen.getByText("Deployment #3")).toBeTruthy();
        expect(screen.getByText("db failed")).toBeTruthy();
        expect(screen.getByText("pods are forbidden").closest("details")).toBeTruthy();
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry" })));
        expect(mocks.retry).toHaveBeenCalledWith("deployment-1");
        expect(screen.queryByText(/deployment-/)).toBeNull();
        expect(screen.getByText(/Git push/)).toBeTruthy();
        cleanup();
        show("deployments", createTestStack({ deployments: [] }));
        expect(screen.getByText("No deployments yet")).toBeTruthy();
    });

    it("shows five services, then all of them, and 25 deployments, then more on request", () => {
        const base = createTestStack();
        const stack = createTestStack({
            members: Array.from({ length: 11 }, (_, index) => ({
                ...base.members[0],
                id: `member-${index}`,
                serviceName: `service-${index}`,
            })),
            deployments: Array.from({ length: 27 }, (_, index) => ({
                ...base.deployments[0],
                id: `deployment-${index}`,
                releaseVersion: index + 1,
            })),
        });
        show("overview", stack);
        expect(screen.getAllByText(/^service-\d+$/)).toHaveLength(5);
        fireEvent.click(screen.getByRole("button", { name: "Show all 11 Apps" }));
        expect(screen.getAllByText(/^service-\d+$/)).toHaveLength(11);
        cleanup();
        show("deployments", stack);
        expect(screen.getAllByText(/^Deployment #\d+$/)).toHaveLength(25);
        expect(screen.getByText("Showing 25 of 27")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Load more" }));
        expect(screen.getAllByText(/^Deployment #\d+$/)).toHaveLength(27);
        expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    });

    it("switches deploying on push, leaving where the file lives to the page header", async () => {
        show("settings");
        expect(screen.queryByText("acme/shop")).toBeNull();
        expect(screen.queryByText("Source")).toBeNull();
        await act(async () => fireEvent.click(screen.getByRole("switch", { name: "Deploy on push" })));
        expect(mocks.deployMode).toHaveBeenCalledWith("stack-1", true);
        expect(screen.getByText(/deploy automatically when nothing needs review/)).toBeTruthy();
    });

    it("turns Environment Previews on and off", async () => {
        show("settings");
        await act(async () => fireEvent.click(screen.getByRole("switch", { name: "Pull request previews" })));
        expect(mocks.previews).toHaveBeenCalledWith("stack-1", true);
        cleanup();
        show("settings", createTestStack({ previewsEnabled: true }));
        await act(async () => fireEvent.click(screen.getByRole("switch", { name: "Pull request previews" })));
        expect(mocks.previews).toHaveBeenLastCalledWith("stack-1", false);
    });

    it("says an Environment Preview follows its pull request, without deploy settings", () => {
        show("settings", createTestStack({ previewPullRequest: 12 }));
        expect(screen.getByText("Preview of pull request #12. Deleted when it closes.")).toBeTruthy();
        expect(screen.queryByRole("switch")).toBeNull();
    });
});

describe("StackAlerts", () => {
    it("says why the Stack failed in plain words and folds what the Compute said", () => {
        mocks.tab = "overview";
        const lifecycleError = 'The Compute couldn\'t do this. Try again.\ndeployments.apps "web" not found';
        render(<StackAlerts stack={createTestStack({ lifecycleError })} />);
        expect(screen.getByText("The Compute couldn't do this. Try again.")).toBeTruthy();
        expect(screen.getByText('deployments.apps "web" not found').closest("details")).toBeTruthy();
    });
});
