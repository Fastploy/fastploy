import {
    type QueryClient,
    type UseQueryOptions,
    useInfiniteQuery,
    useMutation,
    useQuery,
    useQueryClient,
} from "@tanstack/react-query";
import { useContext } from "react";
import { toast } from "sonner";
import type { ApiClient, InputOf, OutputOf } from "@/shared/api/client";
import type { Contract, SentInput } from "@/shared/api/contract";
import { type KeyPrefix, keys } from "@/shared/api/keys";
import { ApiProblem } from "@/shared/api/problem";
import { useAnnounce } from "@/web/lib/accessibility/live-announcer";
import { useApiContext } from "./api-provider";
import { apiPages, apiQuery, callWith, type PagedContract } from "./api-queries";
import { ChangeGroupContext } from "./change-group";
import { presentProblem } from "./problem-ui";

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
    return useQuery({ ...apiQuery(client, contract, input), ...options });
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
    /**
     * Which of the reads the contract's `invalidates` covers the change waits for, all by default. The others are
     * read again in the background, so a slow one, such as a list from GitHub, does not hold the change up.
     */
    waitsFor?: (queryKey: KeyPrefix) => boolean;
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

/** Reads again what the prefix covers, and resolves once the reads the change waits for are in. */
function readAgain(queryClient: QueryClient, queryKey: KeyPrefix, waitsFor: MutationOptions<Contract>["waitsFor"]) {
    if (!waitsFor) return queryClient.invalidateQueries({ queryKey });
    const waited = queryClient.invalidateQueries({ queryKey, predicate: (query) => waitsFor(query.queryKey) });
    void queryClient.invalidateQueries({ queryKey, predicate: (query) => !waitsFor(query.queryKey) });
    return waited;
}

/**
 * A change through the API: on success it invalidates what its contract's `invalidates` names and the Organization's
 * summaries, and announces itself; a failure shows its problem. In a running `ChangeGroupContext` it leaves those
 * reads to the group, which reads each once after its last change.
 */
export function useApiMutation<C extends Contract>(contract: C, options: MutationOptions<C> = {}) {
    const { client } = useApiContext();
    const queryClient = useQueryClient();
    const group = useContext(ChangeGroupContext);
    const announce = useAnnounce();
    const { waitsFor } = options;
    const problems = options.problems ?? "toast";
    const mutation = useMutation<OutputOf<C>, unknown, InputOf<C>>({
        mutationFn: (input) => callWith(client, contract, input),
        onSuccess: async (data, input) => {
            for (const queryKey of ORGANIZATION_SUMMARIES) void queryClient.invalidateQueries({ queryKey });
            const stale = contract.invalidates?.(input as SentInput, data) ?? [];
            await Promise.all(
                stale.map((queryKey) => {
                    const read = () => readAgain(queryClient, queryKey, waitsFor);
                    return group?.gather(JSON.stringify(queryKey), read) ? undefined : read();
                }),
            );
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

export function useApiInfiniteQuery<C extends PagedContract>(contract: C, input: InputOf<C> = {} as InputOf<C>) {
    const { client } = useApiContext();
    return useInfiniteQuery(apiPages(client, contract, input));
}
