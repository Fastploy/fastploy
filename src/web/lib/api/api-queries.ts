import type { ApiClient, InputOf, OutputOf } from "@/shared/api/client";
import type { Contract, SentInput } from "@/shared/api/contract";
import { keys } from "@/shared/api/keys";

/*
 * The options of a read through the API, shared by the hooks a page reads with (`use-api.ts`) and the route loaders
 * that start the same read before the page shows (`page-data.ts`), so both use one key and one cache entry.
 */

type Paged = { nextCursor: string | null };

/** A contract whose answer is one page of a list (`pageQuery` and `page`, src/shared/api/paging.ts). */
export type PagedContract = Contract & { response: { _zod: { output: Paged } } };

/** One call through the typed client, with the signal that stops it when its query is no longer needed. */
export function callWith<C extends Contract>(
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

/** A read, cached under the key its contract and input give (`keys.of`). */
export function apiQuery<C extends Contract>(client: ApiClient, contract: C, input: InputOf<C>) {
    return {
        queryKey: keys.of(contract, input as SentInput),
        queryFn: ({ signal }: { signal?: AbortSignal }) => callWith(client, contract, input, signal),
    };
}

/** A list read forward one page at a time, each page after the cursor the one before it gave. */
export function apiPages<C extends PagedContract>(client: ApiClient, contract: C, input: InputOf<C>) {
    const sent = input as SentInput;
    return {
        queryKey: keys.of(contract, sent),
        initialPageParam: undefined as string | undefined,
        queryFn: ({ pageParam, signal }: { pageParam: string | undefined; signal?: AbortSignal }) =>
            callWith(
                client,
                contract,
                { ...sent, query: { ...sent.query, ...(pageParam ? { cursor: pageParam } : {}) } } as InputOf<C>,
                signal,
            ),
        getNextPageParam: (last: OutputOf<C>) => (last as Paged).nextCursor ?? undefined,
    };
}
