// @vitest-environment jsdom

import { act, renderHook, waitFor } from "@testing-library/react";
import { useCallback } from "react";
import type { ServerActionResult } from "@/shared/model/server-action-error-return.model";
import { useActionQuery } from "./use-action-query";

it("discards a late result after selecting a different resource", async () => {
    let completeOld: (value: ServerActionResult<unknown, string>) => void = () => {};
    const first = new Promise<ServerActionResult<unknown, string>>((resolve) => {
        completeOld = resolve;
    });
    const fetch = vi.fn((id: string) =>
        id === "first" ? first : Promise.resolve({ status: "success" as const, data: "current" }),
    );
    const { result, rerender } = renderHook(
        ({ id }) =>
            useActionQuery(
                useCallback(() => fetch(id), [id]),
                "Load failed.",
            ),
        { initialProps: { id: "first" } },
    );
    rerender({ id: "second" });
    await waitFor(() => expect(result.current.value).toBe("current"));
    await act(async () => completeOld({ status: "success", data: "stale" }));
    expect(result.current.value).toBe("current");
    expect(fetch).toHaveBeenCalledTimes(2);
});
