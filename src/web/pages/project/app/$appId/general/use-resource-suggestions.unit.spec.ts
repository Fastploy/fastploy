// @vitest-environment jsdom

import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { useResourceSuggestions } from "./use-resource-suggestions";

const sample = (cpuAbsolutCores: number, ramAbsolutBytes: number) => ({
    cpuPercent: 0,
    ramPercent: 0,
    cpuAbsolutCores,
    ramAbsolutBytes,
});

describe("resource suggestions", () => {
    afterEach(cleanup);
    it("converts each App's measured usage, and shows only the App asked for", async () => {
        const api = createTestApi();
        api.answer(appContracts.getAppResources, ({ params }) =>
            params.appId === "old" ? sample(8, 1024 * 1024 * 100) : sample(0.125, 1024 * 1024 * 10),
        );
        const { result, rerender } = renderHook(({ appId }) => useResourceSuggestions(appId), {
            initialProps: { appId: "old" },
            wrapper: api.wrapper,
        });
        await waitFor(() => expect(result.current).toEqual({ suggestedMemoryMb: 100, suggestedCpuMillicores: 8000 }));
        rerender({ appId: "new" });
        await waitFor(() => expect(result.current).toEqual({ suggestedMemoryMb: 10, suggestedCpuMillicores: 125 }));
    });
    it("does not show the previous App's sample while its replacement has no running Replica", async () => {
        const api = createTestApi();
        api.answer(appContracts.getAppResources, ({ params }) =>
            params.appId === "old" ? sample(1, 1024 * 1024) : new ApiProblem(400, { detail: "No running Replica." }),
        );
        const { result, rerender } = renderHook(({ appId }) => useResourceSuggestions(appId), {
            initialProps: { appId: "old" },
            wrapper: api.wrapper,
        });
        await waitFor(() => expect(result.current.suggestedCpuMillicores).toBe(1000));
        rerender({ appId: "new" });
        await waitFor(() =>
            expect(result.current).toEqual({ suggestedMemoryMb: undefined, suggestedCpuMillicores: undefined }),
        );
    });
});
