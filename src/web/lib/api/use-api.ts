import { type UseQueryOptions, useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import type { ApiClient, InputOf, OutputOf } from "@/shared/api/client";
import type { Contract, SentInput } from "@/shared/api/contract";
import { type KeyPrefix, keys } from "@/shared/api/keys";
import { ApiProblem } from "@/shared/api/problem";
import { useAnnounce } from "@/web/lib/accessibility/live-announcer";
import { useApiContext } from "./api-provider";
import { presentProblem } from "./problem-ui";

/** One call through the typed client, with the signal that stops it when its query is no longer needed. */
function callWith<C extends Contract>(
    client: ApiClient,
    contract: C,
    input: InputOf<C>,
    signal?: AbortSignal,
): Promise<OutputOf<C>> {
    const call = client.call as (
        contract: C,
        input: InputOf<C>,
        options: { signal?: AbortSignal },
    ) => Promise<OutputOf<C>>;
    return call(contract, input, { signal });
}

/** Shows a failed change as a toast. A 401 shows nothing here, since the sign-in prompt opens for it. */
function showProblemToast(error: unknown) {
    if (!(error instanceof ApiProblem)) {
        toast.error("Something failed on our side. Try again.");
        return;
    }
    const presentation = presentProblem(error);
    if (presentation.kind === "signIn") return;
    toast.error(presentation.summary, presentation.kind === "inline" ? { description: presentation.fix } : undefined);
}

/** A read through the API, cached under the key its contract and input give (`keys.of`). */
export function useApiQuery<C extends Contract>(
    contract: C,
    input: InputOf<C> = {} as InputOf<C>,
    options: Omit<UseQueryOptions<OutputOf<C>, unknown>, "queryKey" | "queryFn"> = {},
) {
    const { client } = useApiContext();
    return useQuery({
        queryKey: keys.of(contract, input as SentInput),
        queryFn: ({ signal }) => callWith(client, contract, input, signal),
        ...options,
    });
}

type MutationOptions<C extends Contract> = {
    onSuccess?: (data: OutputOf<C>, input: InputOf<C>) => void;
    /** What a screen reader hears once the change succeeded, such as "Organization name saved". */
    announce?: string | ((data: OutputOf<C>) => string);
    /**
     * `toast` (the default) shows a failed change as a toast. `caller` leaves it to the caller, such as a form that
     * puts field errors under its fields or `Toast.fromMutation`.
     */
    problems?: "toast" | "caller";
};

/**
 * The pages that sum up the whole Organization: the Overview (its Projects, Apps, Deployments and Compute) and the
 * Domains page (every App's domains). Nearly any change shows on one of them, and a page left within the 30 s its
 * answer stays fresh would otherwise show it as it was. Marking one nobody watches costs nothing until it opens; one
 * on screen reads again in the background, so a change's pending state never waits on a whole summary.
 */
const ORGANIZATION_SUMMARIES: KeyPrefix[] = [
    ["app", "overview"],
    ["app", "domains"],
];

/**
 * A change through the API: on success it invalidates what its contract's `invalidates` names and the Organization's
 * summaries, and announces itself; a failure shows its problem.
 */
export function useApiMutation<C extends Contract>(contract: C, options: MutationOptions<C> = {}) {
    const { client } = useApiContext();
    const queryClient = useQueryClient();
    const announce = useAnnounce();
    const problems = options.problems ?? "toast";
    const mutation = useMutation<OutputOf<C>, unknown, InputOf<C>>({
        mutationFn: (input) => callWith(client, contract, input),
        onSuccess: async (data, input) => {
            for (const queryKey of ORGANIZATION_SUMMARIES) void queryClient.invalidateQueries({ queryKey });
            const stale = contract.invalidates?.(input as SentInput, data) ?? [];
            await Promise.all(stale.map((queryKey) => queryClient.invalidateQueries({ queryKey })));
            if (options.announce)
                announce(typeof options.announce === "function" ? options.announce(data) : options.announce);
            options.onSuccess?.(data, input);
        },
        onError: (error) => {
            if (problems === "toast") showProblemToast(error);
        },
    });
    return Object.assign(mutation, { problems });
}

type Paged = { nextCursor: string | null };

/** A list that pages (`pageQuery` and `page`, src/shared/api/paging.ts), read forward one page at a time. */
export function useApiInfiniteQuery<C extends Contract & { response: { _zod: { output: Paged } } }>(
    contract: C,
    input: InputOf<C> = {} as InputOf<C>,
) {
    const { client } = useApiContext();
    const sent = input as SentInput;
    return useInfiniteQuery({
        queryKey: keys.of(contract, sent),
        initialPageParam: undefined as string | undefined,
        queryFn: ({ pageParam, signal }) =>
            callWith(
                client,
                contract,
                { ...sent, query: { ...sent.query, ...(pageParam ? { cursor: pageParam } : {}) } } as InputOf<C>,
                signal,
            ),
        getNextPageParam: (last: OutputOf<C>) => (last as Paged).nextCursor ?? undefined,
    });
}
