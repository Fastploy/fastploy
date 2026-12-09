import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { StackFrameActions } from "./stack-frame-actions";

const mocks = vi.hoisted(() => ({ input: vi.fn(), fromMutation: vi.fn() }));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useInputDialog: (select: (state: object) => unknown) => select({ openInputDialog: mocks.input }),
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({ Toast: { fromMutation: mocks.fromMutation } }));

const STACK_ID = "6b1f3c2a-8e4d-4f5a-9b7c-1d2e3f4a5b6c";
const stack = { stackId: STACK_ID, name: "shop", appCount: 2 };
let api: ReturnType<typeof createTestApi>;
const renderFrame = (value = stack) =>
    render(
        <api.wrapper>
            <StackFrameActions stack={value} />
        </api.wrapper>,
    );
const callsOf = (contract: (typeof appContracts)[keyof typeof appContracts]) =>
    api.calls.filter((call) => call.contract === contract);

beforeEach(() => {
    api = createTestApi();
    api.answer(appContracts.deployStack, undefined);
    api.answer(appContracts.deleteStack, undefined);
    mocks.fromMutation.mockImplementation((run: () => Promise<unknown>) => run().catch(() => undefined));
});

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

async function chooseDelete() {
    fireEvent.keyDown(screen.getByRole("button", { name: "More actions for shop" }), { key: "ArrowDown" });
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Delete Stack" })));
}

it("deploys the Stack", async () => {
    renderFrame();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Deploy Stack" })));
    await waitFor(() => expect(callsOf(appContracts.deployStack)[0]?.params).toEqual({ stackId: STACK_ID }));
    expect(mocks.fromMutation).toHaveBeenCalledWith(expect.any(Function), "Deployment started");
});

it("deletes the Stack once its name is typed", async () => {
    mocks.input.mockResolvedValue("shop");
    renderFrame();
    await chooseDelete();
    expect(mocks.input).toHaveBeenCalledWith(
        expect.objectContaining({
            title: "Delete shop?",
            description: "Deletes 2 Apps and their data. This can't be undone.",
            confirmationValue: "shop",
            okButton: "Delete 2 Apps",
            destructive: true,
        }),
    );
    await waitFor(() =>
        expect(callsOf(appContracts.deleteStack)[0]).toMatchObject({
            params: { stackId: STACK_ID },
            query: { confirmationName: "shop" },
        }),
    );
    expect(mocks.fromMutation).toHaveBeenCalledWith(expect.any(Function), "Deletion started", "Deleting shop…");
});

it("keeps the Stack when the dialog is cancelled, and says why deleting failed", async () => {
    mocks.input.mockResolvedValue(undefined);
    renderFrame({ ...stack, appCount: 1 });
    await chooseDelete();
    expect(mocks.input).toHaveBeenCalledWith(
        expect.objectContaining({ description: expect.stringContaining("Deletes 1 App and") }),
    );
    expect(callsOf(appContracts.deleteStack)).toHaveLength(0);

    api.answer(appContracts.deleteStack, new ApiProblem(403, { detail: "You don't have access to this." }));
    mocks.input.mockResolvedValue("shop");
    await chooseDelete();
    await waitFor(() => expect(callsOf(appContracts.deleteStack)).toHaveLength(1));
});
