import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import { ApiProblem } from "@/shared/api/problem";

const GATEWAY_ERRORS = new Set([502, 503, 504]);
const MOST_RETRIES = 3;

/**
 * Whether a failed read is tried again: after a network error (`fetch` rejects with a `TypeError`) or a gateway
 * error, at most three times. Never a 4xx, which another try answers the same, nor an offline Compute.
 */
export function shouldRetry(failureCount: number, error: unknown) {
    if (failureCount >= MOST_RETRIES) return false;
    if (error instanceof ApiProblem) return GATEWAY_ERRORS.has(error.status) && error.code !== "compute_offline";
    return error instanceof TypeError;
}

/**
 * The dashboard's one `QueryClient`: answers stay fresh for 30 s and are read again when the window regains focus,
 * and every failed query and change goes to `onProblem` (the sign-in prompt on a 401, `/me` again on a 403).
 */
export function createQueryClient({ onProblem }: { onProblem: (error: unknown) => void }) {
    return new QueryClient({
        queryCache: new QueryCache({ onError: (error) => onProblem(error) }),
        mutationCache: new MutationCache({ onError: (error) => onProblem(error) }),
        defaultOptions: {
            queries: { staleTime: 30_000, refetchOnWindowFocus: true, retry: shouldRetry },
            mutations: { retry: false },
        },
    });
}
