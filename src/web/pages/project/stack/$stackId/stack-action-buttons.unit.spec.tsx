import { act, render as baseRender, cleanup, fireEvent, screen } from "@testing-library/react";
import type { ComponentType, ReactElement, ReactNode } from "react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import StackActionButtons from "./stack-action-buttons";
import { useOrphanDeletes } from "./stack-status";
import { createTestPlan } from "./stack-test.fixture";

let routing = createTestRouter();
/** Renders inside a test router, as links and navigation hooks need, around the spec's own wrapper if it gives one. */
function render(ui: ReactElement, options: { wrapper?: ComponentType<{ children: ReactNode }> } = {}) {
    routing = createTestRouter();
    const Inner = options.wrapper;
    return baseRender(ui, {
        wrapper: ({ children }) => <routing.wrapper>{Inner ? <Inner>{children}</Inner> : children}</routing.wrapper>,
    });
}

const mocks = vi.hoisted(() => ({
    info: vi.fn(),
    confirm: vi.fn(),
    input: vi.fn(),
    fromMutation: vi.fn(),
    actions: {
        applyStackPlan: vi.fn(),
        deleteStack: vi.fn(),
        planStack: vi.fn(),
        restartStack: vi.fn(),
        startStack: vi.fn(),
        stopStack: vi.fn(),
        unlinkStack: vi.fn(),
    },
    cancelStackDeployment: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { info: mocks.info } }));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useConfirmDialog: (select: (state: object) => unknown) => select({ openConfirmDialog: mocks.confirm }),
    useInputDialog: (select: (state: object) => unknown) => select({ openInputDialog: mocks.input }),
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: { fromMutation: mocks.fromMutation },
}));
type Input = {
    params: { stackId: string; planId: string };
    body?: { deleteOrphans: string[] };
    query?: { confirmationName: string };
};
/** Each change goes through the API; the fakes take what the request names. */
vi.mock("@/web/lib/api/use-api", () => ({
    useApiMutation: ({ path }: { path: string }) => ({
        mutateAsync: async ({ params, body, query }: Input) => {
            const { actions } = mocks;
            if (path === "/plans/:planId/apply")
                return (await actions.applyStackPlan(params.planId, body?.deleteOrphans))?.data;
            if (path === "/stacks/:stackId") return actions.deleteStack(params.stackId, query?.confirmationName);
            if (path === "/stacks/:stackId/deployment/cancel") return mocks.cancelStackDeployment(params.stackId);
            const verb = path.split("/").at(-1) as "start" | "stop" | "restart" | "unlink" | "plan";
            return actions[`${verb}Stack`](params.stackId);
        },
    }),
}));

type Stack = Parameters<typeof StackActionButtons>[0]["stack"];
const stack: Stack = {
    id: "stack-1",
    name: "shop",
    projectId: "project-1",
    environmentId: "env-1",
    desiredState: "RUNNING",
    lifecycleStatus: "RUNNING",
    plan: createTestPlan(),
    members: [{ id: "member-1" }],
    deployments: [],
};

const renderButtons = (overrides: Partial<Stack> = {}, canDelete = true, canWrite = true) =>
    render(<StackActionButtons stack={{ ...stack, ...overrides }} canWrite={canWrite} canDelete={canDelete} />);
const openMenu = () =>
    fireEvent.keyDown(screen.getByRole("button", { name: "Stack lifecycle actions" }), { key: "ArrowDown" });
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;

beforeEach(() => {
    mocks.fromMutation.mockImplementation((run: () => Promise<unknown>) => run().catch(() => undefined));
});
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

describe("StackActionButtons", () => {
    it("plans from the branch and applies the latest plan", async () => {
        renderButtons();
        await act(async () => fireEvent.click(button("Plan again")));
        expect(mocks.actions.planStack).toHaveBeenCalledWith("stack-1");
        await act(async () => fireEvent.click(button("Deploy Stack")));
        expect(mocks.actions.applyStackPlan).toHaveBeenCalledWith(stack.plan?.id, []);
        expect(mocks.confirm).not.toHaveBeenCalled();
        expect(mocks.info).not.toHaveBeenCalled();
    });

    it("deletes the removed services chosen on the Plan tab only after confirmation", async () => {
        const plan = createTestPlan({
            services: [{ service: "old-db", action: "orphaned", changes: [], hasData: true }],
        });
        useOrphanDeletes.setState({ planId: plan.id, names: ["old-db"] });
        mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        renderButtons({ plan });
        await act(async () => fireEvent.click(button("Deploy Stack")));
        expect(mocks.confirm).toHaveBeenCalledWith(
            expect.objectContaining({ title: "Delete old-db?", okButton: "Delete and apply", destructive: true }),
        );
        expect(mocks.actions.applyStackPlan).not.toHaveBeenCalled();
        await act(async () => fireEvent.click(button("Deploy Stack")));
        expect(mocks.actions.applyStackPlan).toHaveBeenCalledWith(plan.id, ["old-db"]);
        useOrphanDeletes.setState({ planId: undefined, names: [] });
    });

    it("says to set the missing secrets when the plan applied without deploying", async () => {
        mocks.actions.applyStackPlan.mockResolvedValue({ status: "success", data: { waitingForSecrets: true } });
        renderButtons();
        await act(async () => fireEvent.click(button("Deploy Stack")));
        expect(mocks.info).toHaveBeenCalledWith("Applied. Set the missing secrets, then apply again to deploy.");
    });

    it("offers a redeploy when nothing changed, and nothing while a plan is invalid or blocked", () => {
        renderButtons({ plan: createTestPlan({ services: [{ service: "web", action: "unchanged", changes: [] }] }) });
        expect(button("Redeploy").disabled).toBe(false);
        cleanup();
        renderButtons({ plan: createTestPlan({ status: "INVALID", services: [] }) });
        expect(button("Redeploy").disabled).toBe(true);
        cleanup();
        renderButtons({
            plan: createTestPlan({ services: [{ service: "db", action: "blocked", changes: [], reason: "x" }] }),
        });
        expect(button("Deploy Stack").disabled).toBe(true);
        cleanup();
        renderButtons({ plan: undefined });
        expect(button("Redeploy").disabled).toBe(true);
    });

    it("offers Cancel deployment instead of applying while one runs, and cancels only once confirmed", async () => {
        mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        renderButtons({ deployments: [{ status: "DEPLOYING" }] });
        expect(screen.queryByRole("button", { name: "Deploy Stack" })).toBeNull();

        await act(async () => fireEvent.click(button("Cancel deployment")));
        expect(mocks.confirm).toHaveBeenCalledWith(
            expect.objectContaining({
                title: "Cancel this deployment?",
                description: "Apps not deployed yet stay as they are. One deploying goes back to its previous version.",
                okButton: "Cancel deployment",
            }),
        );
        expect(mocks.cancelStackDeployment).not.toHaveBeenCalled();
        await act(async () => fireEvent.click(button("Cancel deployment")));
        expect(mocks.cancelStackDeployment).toHaveBeenCalledExactlyOnceWith("stack-1");
    });

    it("starts a stopped Stack instead of applying", async () => {
        renderButtons({ desiredState: "STOPPED" });
        await act(async () => fireEvent.click(button("Start")));
        expect(mocks.actions.startStack).toHaveBeenCalledWith("stack-1");
    });

    it("unlinks after confirmation and returns to the Project", async () => {
        mocks.confirm.mockResolvedValue(true);
        renderButtons();
        openMenu();
        await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Unlink fastploy.yaml" })));
        expect(mocks.actions.unlinkStack).toHaveBeenCalledWith("stack-1");
        expect(routing.navigate).toHaveBeenCalledWith(expect.objectContaining({ href: "/project-1/env-1" }));
    });

    it("restarts, stops with undo, and deletes only with the typed name", async () => {
        mocks.confirm.mockResolvedValue(true);
        mocks.input.mockResolvedValue("shop");
        renderButtons();
        openMenu();
        await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Restart Apps" })));
        expect(mocks.actions.restartStack).toHaveBeenCalledWith("stack-1");
        openMenu();
        await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Stop Stack" })));
        expect(mocks.actions.stopStack).toHaveBeenCalledWith("stack-1");
        openMenu();
        await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Delete Stack and Apps" })));
        expect(mocks.input).toHaveBeenCalledWith(
            expect.objectContaining({
                description: expect.stringMatching(
                    /^Deletes \d+ Apps? and their data\. To keep them, unlink the file instead\.$/,
                ),
                confirmationValue: "shop",
                destructive: true,
            }),
        );
        expect(mocks.actions.deleteStack).toHaveBeenCalledWith("stack-1", "shop");
        expect(routing.navigate).toHaveBeenCalledWith(expect.objectContaining({ href: "/project-1/env-1" }));
    });

    it("does nothing when a confirmation is dismissed, and hides delete from people who cannot delete", async () => {
        mocks.confirm.mockResolvedValue(false);
        mocks.input.mockResolvedValue(undefined);
        renderButtons({}, false);
        openMenu();
        expect(screen.queryByRole("menuitem", { name: "Delete Stack and Apps" })).toBeNull();
        await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Restart Apps" })));
        openMenu();
        await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Unlink fastploy.yaml" })));
        expect(mocks.actions.restartStack).not.toHaveBeenCalled();
        expect(mocks.actions.unlinkStack).not.toHaveBeenCalled();
    });

    it("shows nothing to people who cannot change the Stack", () => {
        const { container } = renderButtons({}, false, false);
        expect(container.textContent).toBe("");
    });
});
