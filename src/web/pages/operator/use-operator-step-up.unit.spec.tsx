const mocks = vi.hoisted(() => ({ code: vi.fn(), error: vi.fn() }));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useInputDialog: (selector: (state: { openInputDialog: typeof mocks.code }) => unknown) =>
        selector({ openInputDialog: mocks.code }),
}));
vi.mock("sonner", () => ({ toast: { error: mocks.error } }));

import { renderHook } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { useOperatorStepUp } from "./use-operator-step-up";

beforeEach(() => {
    vi.resetAllMocks();
    mocks.code.mockResolvedValue("123456");
});

const change = { action: "setUserBan", target: "user-2" } as const;

function verify(api: ReturnType<typeof createTestApi>) {
    return renderHook(() => useOperatorStepUp(), { wrapper: api.wrapper }).result.current(change);
}

const confirmations = (api: ReturnType<typeof createTestApi>) =>
    api.calls.filter(({ contract }) => contract === appContracts.confirmOperatorChange);

it("confirms the operator with a 6-digit code for this one change", async () => {
    const api = createTestApi();
    api.answer(appContracts.hasOperatorConfirmation, { active: false });
    api.answer(appContracts.confirmOperatorChange, {});
    expect(await verify(api)).toBe(true);
    expect(mocks.code).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Confirm it's you", pattern: "[0-9]{6}" }),
    );
    expect(confirmations(api)[0]?.body).toEqual({ code: "123456", change });
});

it("asks for no code while the same change's confirmation, left by its refusal, is unspent", async () => {
    const api = createTestApi();
    api.answer(appContracts.hasOperatorConfirmation, { active: true });
    expect(await verify(api)).toBe(true);
    expect(api.calls[0]?.query).toEqual(change);
    expect(mocks.code).not.toHaveBeenCalled();
});

it("asks for a code when the server can't say whether one is held", async () => {
    const api = createTestApi();
    api.answer(appContracts.hasOperatorConfirmation, new ApiProblem(500, {}));
    api.answer(appContracts.confirmOperatorChange, {});
    expect(await verify(api)).toBe(true);
    expect(mocks.code).toHaveBeenCalledOnce();
});

it("asks nothing more of the server when the code is cancelled", async () => {
    const api = createTestApi();
    api.answer(appContracts.hasOperatorConfirmation, { active: false });
    mocks.code.mockResolvedValue(undefined);
    expect(await verify(api)).toBeUndefined();
    expect(confirmations(api)).toEqual([]);
});

it("says why a code was refused", async () => {
    const api = createTestApi();
    api.answer(appContracts.hasOperatorConfirmation, { active: false });
    const refusal = "That code didn't work. Enter the current code from your authenticator app.";
    api.answer(appContracts.confirmOperatorChange, new ApiProblem(400, { detail: refusal }));
    expect(await verify(api)).toBeUndefined();
    expect(mocks.error).toHaveBeenLastCalledWith(refusal);
});
