import { ApiProblem } from "@/shared/api/problem";
import { createQueryClient, shouldRetry } from "./query-client";

describe("the dashboard's QueryClient", () => {
    it("keeps answers fresh for 30 s and reads again when the window regains focus", () => {
        const client = createQueryClient({ onProblem: vi.fn() });
        expect(client.getDefaultOptions().queries).toMatchObject({ staleTime: 30_000, refetchOnWindowFocus: true });
        // A change is never sent twice on its own.
        expect(client.getDefaultOptions().mutations?.retry).toBe(false);
    });

    it("retries a read only after a network error or a gateway error, at most three times, and never a 4xx", () => {
        expect(shouldRetry(0, new TypeError("Failed to fetch"))).toBe(true);
        for (const status of [502, 503, 504]) expect(shouldRetry(1, new ApiProblem(status, {}))).toBe(true);
        expect(shouldRetry(3, new ApiProblem(502, {}))).toBe(false);
        for (const status of [400, 401, 403, 404, 409, 422, 429, 500])
            expect(shouldRetry(0, new ApiProblem(status, {}))).toBe(false);
        // An offline Compute stays offline for longer than a retry waits.
        expect(shouldRetry(0, new ApiProblem(503, { code: "compute_offline" }))).toBe(false);
        expect(shouldRetry(0, new Error("boom"))).toBe(false);
    });

    it("hands every failed query and change to the problem mapping", async () => {
        const onProblem = vi.fn();
        const client = createQueryClient({ onProblem });
        const problem = new ApiProblem(401, {});
        await client
            .fetchQuery({ queryKey: ["app", "me", {}], queryFn: () => Promise.reject(problem) })
            .catch(() => undefined);
        expect(onProblem).toHaveBeenCalledWith(problem);
        const mutation = client.getMutationCache().build(client, { mutationFn: () => Promise.reject(problem) });
        await mutation.execute(undefined).catch(() => undefined);
        expect(onProblem).toHaveBeenCalledTimes(2);
    });
});
