import { QueryObserver } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { keys } from "@/shared/api/keys";
import { appContracts } from "@/shared/contracts/app";
import { useAppSettingSave } from "./use-app-setting-save";

it("holds a save until the App and its settings are read again, not until its usage is", async () => {
    const api = createTestApi();
    api.answer(appContracts.saveAppBranch, undefined);
    /** A read on screen, answered already; the next one answers when the test says. */
    const onScreen = (queryKey: readonly unknown[]) => {
        const next = Promise.withResolvers<string>();
        api.queryClient.setQueryData(queryKey, "before");
        const observer = new QueryObserver(api.queryClient, {
            queryKey,
            queryFn: () => next.promise,
            staleTime: 60_000,
        });
        observer.subscribe(() => undefined);
        return { answer: () => next.resolve("after"), reading: () => observer.getCurrentResult().isFetching };
    };
    const params = { appId: "app-1" };
    const app = onScreen(keys.of(appContracts.getApp, { params }));
    const settings = onScreen(keys.of(appContracts.getAppSettings, { params }));
    const usage = onScreen(keys.of(appContracts.getAppMetrics, { params, query: { range: "1h" } }));
    const { result } = renderHook(() => useAppSettingSave(appContracts.saveAppBranch, "app-1"), {
        wrapper: api.wrapper,
    });

    const saved = vi.fn();
    act(() => {
        void result.current({ gitBranch: "main", rootDirectory: "" }).then(saved);
    });
    await waitFor(() => expect([app, settings, usage].every(({ reading }) => reading())).toBe(true));
    await act(async () => app.answer());
    expect(saved).not.toHaveBeenCalled();
    await act(async () => settings.answer());
    await waitFor(() => expect(saved).toHaveBeenCalledWith(expect.objectContaining({ status: "success" })));
    expect(usage.reading()).toBe(true);
});
