import type { InputOf, OutputOf } from "@/shared/api/client";
import type { Contract, SentInput } from "@/shared/api/contract";
import { keys } from "@/shared/api/keys";
import { appContracts } from "@/shared/contracts/app";
import { apiPages, apiQuery, type PagedContract } from "./api-queries";
import type { DashboardClients } from "./dashboard-clients";

type Me = OutputOf<typeof appContracts.getMe>;

/*
 * What a page reads first, started by its route's loader while the page's code loads, and again when a link to it is
 * hovered or focused. A navigation waits a moment for those reads, so a page that answers quickly shows once, with
 * its data; a slower one shows its own loading state, laid out as the page is. A read that fails is left to the page,
 * which shows the failure where the data would be.
 */

/** How long a navigation waits for its page's first reads before the page shows its own loading state. */
const PAGE_DATA_WAIT_MS = 300;

/** One read a page starts with. An answer already cached stays: the page shows it and reads it again if it is stale. */
export type PageRead = (clients: DashboardClients) => Promise<unknown>;

export function read<C extends Contract>(contract: C, input: InputOf<C> = {} as InputOf<C>): PageRead {
    return ({ queryClient, client }) => {
        const options = apiQuery(client, contract, input);
        if (queryClient.getQueryData(options.queryKey) !== undefined) return Promise.resolve();
        return queryClient.query(options);
    };
}

/** A permission `/me` answers with yes or no, such as `manageTeam`. */
type Permission = Exclude<keyof Me["can"], "operator">;

/** A read only for someone who may, by the `/me` the frame has read: the page shows anyone else No access instead. */
export function readIfAllowed(permission: Permission, start: PageRead): PageRead {
    return (clients) => {
        const me = clients.queryClient.getQueryData<Me>(keys.of(appContracts.getMe));
        return me?.can[permission] ? start(clients) : Promise.resolve();
    };
}

/** A read, then the one its answer names, such as a Deployment and then its App. */
export function readThen<C extends Contract>(
    contract: C,
    input: InputOf<C>,
    next: (answer: OutputOf<C>) => PageRead,
): PageRead {
    return async (clients) => {
        await read(contract, input)(clients);
        const answer = clients.queryClient.getQueryData<OutputOf<C>>(keys.of(contract, input as SentInput));
        if (answer !== undefined) await next(answer)(clients);
    };
}

/** The first page of a list read a page at a time (`useApiInfiniteQuery`). */
export function readPages<C extends PagedContract>(contract: C, input: InputOf<C> = {} as InputOf<C>): PageRead {
    return ({ queryClient, client }) => {
        const options = apiPages(client, contract, input);
        if (queryClient.getQueryData(options.queryKey) !== undefined) return Promise.resolve();
        return queryClient.infiniteQuery(options);
    };
}

/** A read outside the API, such as a docs page's Markdown, by its TanStack Query options. */
export function readQuery(options: { queryKey: readonly unknown[]; queryFn: () => Promise<unknown> }): PageRead {
    return ({ queryClient }) =>
        queryClient.getQueryData(options.queryKey) !== undefined ? Promise.resolve() : queryClient.query(options);
}

/** Starts a page's reads and settles once they have answered or `waitMs` passed, whichever comes first. */
export async function startPageData(clients: DashboardClients, reads: PageRead[], waitMs = PAGE_DATA_WAIT_MS) {
    if (reads.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answered = Promise.all(reads.map((start) => start(clients).catch(() => undefined)));
    const waited = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
    });
    await Promise.race([answered, waited]);
    clearTimeout(timer);
}
