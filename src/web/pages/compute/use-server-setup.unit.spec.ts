// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { computeContracts } from "@/shared/contracts/app/compute";
import { useServerSetup } from "./use-server-setup";

afterEach(cleanup);

const issued = (setupCode: string) => ({ computeId: "compute", installerCommand: `install ${setupCode}`, setupCode });

function renderSetup() {
    const api = createTestApi();
    const invalidated = vi.spyOn(api.queryClient, "invalidateQueries");
    const view = renderHook(() => useServerSetup(), { wrapper: api.wrapper });
    return { api, invalidated, ...view };
}

/** The next read of the install, as its interval would make it. */
const readAgain = (api: ReturnType<typeof createTestApi>) =>
    act(() => api.queryClient.refetchQueries({ queryKey: ["app", "server-install"] }));

it("follows the install of the code it was given until the Server is installed", async () => {
    const { api, invalidated, result } = renderSetup();
    const refused = { step: "preflight", state: "FAILED", detail: "cgroups: /sys/fs/cgroup is tmpfs, …" };
    api.answer(computeContracts.getServerInstall, { steps: [refused], serverName: null });
    await act(() => result.current.begin(async () => issued("FP-AAAA")));
    expect(result.current.setup).toEqual({ computeId: "compute", command: "install FP-AAAA", setupCode: "FP-AAAA" });

    await waitFor(() => expect(result.current.steps).toEqual([refused]));
    // The setup code travels in the body, never in an address.
    expect(api.calls[0]).toMatchObject({ params: { computeId: "compute" }, body: { setupCode: "FP-AAAA" } });
    expect(result.current).toMatchObject({ serverName: undefined, installed: false });
    expect(invalidated).not.toHaveBeenCalled();

    const done = { step: "installed", state: "SUCCEEDED", detail: null };
    api.answer(computeContracts.getServerInstall, { steps: [done], serverName: "home-vm-1" });
    await readAgain(api);
    await waitFor(() => expect(result.current).toMatchObject({ serverName: "home-vm-1", installed: true }));
    // The new Server shows on the Compute's page and in the list.
    expect(invalidated).toHaveBeenCalledWith({ queryKey: ["app", "computes"] });

    act(() => result.current.reset());
    expect(result.current).toMatchObject({ steps: [], installed: false, serverName: undefined });
    expect(result.current.setup).toBeUndefined();
});

it("drops a code that answers after a reset or a newer code, and a refused one", async () => {
    let finish: (value: ReturnType<typeof issued>) => void = () => {};
    const late = () =>
        new Promise<ReturnType<typeof issued>>((resolve) => {
            finish = resolve;
        });
    const { api, result } = renderSetup();
    api.answer(computeContracts.getServerInstall, { steps: [], serverName: null });
    let pending: Promise<void> | undefined;
    act(() => {
        pending = result.current.begin(late);
    });
    act(() => result.current.reset());
    await act(async () => {
        finish(issued("FP-OLD"));
        await pending;
    });
    expect(result.current.setup).toBeUndefined();

    act(() => {
        pending = result.current.begin(late);
    });
    await act(() => result.current.begin(async () => issued("FP-BBBB")));
    await act(async () => {
        finish(issued("FP-AAAA"));
        await pending;
    });
    expect(result.current.setup?.setupCode).toBe("FP-BBBB");

    await act(() => result.current.begin(() => Promise.reject(new Error("refused"))));
    expect(result.current.setup).toBeUndefined();
});
