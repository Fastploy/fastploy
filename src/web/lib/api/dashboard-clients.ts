import type { QueryClient } from "@tanstack/react-query";
import { type ApiClient, createApiClient } from "@/shared/api/client";
import { createQueryClient } from "./query-client";

/**
 * The dashboard's one query cache and typed API client. The router hands them to its loaders and the root layout to
 * its providers, so a read a loader starts is the one the page then shows. `onProblem` is what a failed read or change
 * does beyond its own presentation; the providers set it once they know who is signed in.
 */
export type DashboardClients = {
    queryClient: QueryClient;
    client: ApiClient;
    onProblem: { current: (error: unknown) => void };
};

export function createDashboardClients(): DashboardClients {
    const onProblem: DashboardClients["onProblem"] = { current: () => undefined };
    return {
        queryClient: createQueryClient({ onProblem: (error) => onProblem.current(error) }),
        client: createApiClient({ origin: "" }),
        onProblem,
    };
}
