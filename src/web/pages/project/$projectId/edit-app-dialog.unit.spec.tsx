import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { useCreateAppFlow } from "./edit-app-dialog";

const mocks = vi.hoisted(() => ({ input: vi.fn() }));
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: { fromMutation: (run: () => Promise<unknown>) => run().catch(() => undefined) },
}));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useInputDialog: (select: (state: object) => unknown) => select({ openInputDialog: mocks.input }),
}));

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

function providersOf(api: ReturnType<typeof createTestApi>, routing: ReturnType<typeof createTestRouter>) {
    return ({ children }: { children: ReactNode }) => (
        <routing.wrapper>
            <api.wrapper>{children}</api.wrapper>
        </routing.wrapper>
    );
}

describe("useCreateAppFlow", () => {
    it("creates a named App and opens its source setup", async () => {
        const api = createTestApi();
        const routing = createTestRouter();
        api.answer(appContracts.createApp, { id: "api" });
        mocks.input.mockResolvedValue("API");
        const { result } = renderHook(() => useCreateAppFlow("project", "env"), { wrapper: providersOf(api, routing) });
        await act(() => result.current());
        expect(mocks.input).toHaveBeenCalledWith(
            expect.objectContaining({ title: "New App", description: null, okButton: "Create App", inputValue: "" }),
        );
        expect(api.calls[0]).toMatchObject({
            params: { projectId: "project" },
            body: { name: "API", environmentId: "env" },
        });
        await waitFor(() =>
            expect(routing.navigate).toHaveBeenCalledWith(
                expect.objectContaining({
                    href: "/project/env/api/settings",
                    resetScroll: false,
                }),
            ),
        );
    });

    it("renames an existing App in place, and stops when cancelled or refused", async () => {
        const api = createTestApi();
        const routing = createTestRouter();
        const answers = [{ id: "api" }, new ApiProblem(400, { detail: "Name taken." })];
        api.answer(appContracts.renameApp, () => answers.shift());
        mocks.input.mockResolvedValueOnce("Gateway").mockResolvedValueOnce(undefined).mockResolvedValueOnce("Again");
        const { result } = renderHook(() => useCreateAppFlow("project", "env", { id: "api", name: "API" }), {
            wrapper: providersOf(api, routing),
        });
        await act(() => result.current());
        expect(mocks.input).toHaveBeenCalledWith(
            expect.objectContaining({ title: "Rename App", okButton: "Rename", inputValue: "API" }),
        );
        expect(api.calls[0]).toMatchObject({ params: { appId: "api" }, body: { name: "Gateway" } });
        await act(() => result.current());
        expect(api.calls).toHaveLength(1);
        await act(() => result.current());
        expect(api.calls).toHaveLength(2);
        expect(routing.navigate).not.toHaveBeenCalled();
    });
});
