import { testMe } from "@/__tests__/api-test-client";
import type { ApiClient } from "@/shared/api/client";
import { keys } from "@/shared/api/keys";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import type { DashboardClients } from "./dashboard-clients";
import { read, readIfAllowed, readPages, readThen, startPageData } from "./page-data";
import { createQueryClient } from "./query-client";

function clientsAnswering(call: (contract: unknown, input: unknown) => Promise<unknown>): DashboardClients {
    return {
        queryClient: createQueryClient({ onProblem: () => undefined }),
        client: { call: vi.fn(call) } as unknown as ApiClient,
        onProblem: { current: () => undefined },
    };
}

describe("a page's first reads", () => {
    afterEach(() => vi.useRealTimers());

    it("caches each answer under the key the page reads it with", async () => {
        const clients = clientsAnswering(async () => ({ projects: [] }));
        await startPageData(clients, [read(appContracts.listProjects)]);
        expect(clients.queryClient.getQueryData(keys.of(appContracts.listProjects, {}))).toEqual({ projects: [] });
    });

    it("caches a paged list's first page as the list's hook reads it", async () => {
        const clients = clientsAnswering(async () => ({ deployments: [], nextCursor: "next" }));
        const input = { query: { limit: 50 } };
        await startPageData(clients, [readPages(appContracts.listDeployments, input)]);
        expect(clients.queryClient.getQueryData(keys.of(appContracts.listDeployments, input))).toEqual({
            pages: [{ deployments: [], nextCursor: "next" }],
            pageParams: [undefined],
        });
    });

    it("reads what the first answer names, also when that answer was cached", async () => {
        const clients = clientsAnswering(async (contract) =>
            contract === appContracts.getDeployment ? { app: { id: "web" } } : { app: { id: "web", name: "Web" } },
        );
        const input = { params: { deploymentId: "d-1" } };
        const reads = [
            readThen(appContracts.getDeployment, input, ({ app }) =>
                read(appContracts.getApp, { params: { appId: app.id } }),
            ),
        ];
        await startPageData(clients, reads);
        const appKey = keys.of(appContracts.getApp, { params: { appId: "web" } });
        expect(clients.queryClient.getQueryData(appKey)).toEqual({ app: { id: "web", name: "Web" } });

        clients.queryClient.removeQueries({ queryKey: appKey });
        await startPageData(clients, reads);
        expect(clients.queryClient.getQueryData(appKey)).toBeDefined();
        expect(clients.client.call).toHaveBeenCalledTimes(3);
    });

    it("starts a read only for someone the frame's /me allows", async () => {
        const clients = clientsAnswering(async () => ({}));
        const reads = [readIfAllowed("manageTeam", read(appContracts.getTeam))];
        await startPageData(clients, reads);
        clients.queryClient.setQueryData(keys.of(appContracts.getMe), testMe({ admin: false }));
        await startPageData(clients, reads);
        expect(clients.client.call).not.toHaveBeenCalled();
        clients.queryClient.setQueryData(keys.of(appContracts.getMe), testMe());
        await startPageData(clients, reads);
        expect(clients.client.call).toHaveBeenCalledOnce();
    });

    it("keeps an answer already cached, even a stale one, rather than waiting for it again", async () => {
        const clients = clientsAnswering(async () => ({ projects: ["new"] }));
        clients.queryClient.setQueryData(keys.of(appContracts.listProjects, {}), { projects: ["cached"] });
        await startPageData(clients, [read(appContracts.listProjects)]);
        expect(clients.client.call).not.toHaveBeenCalled();
    });

    it("waits no longer than its wait, so a slow read shows the page's own loading state", async () => {
        vi.useFakeTimers();
        const clients = clientsAnswering(() => new Promise(() => undefined));
        let settled = false;
        void startPageData(clients, [read(appContracts.listProjects)], 300).then(() => {
            settled = true;
        });
        await vi.advanceTimersByTimeAsync(299);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toBe(true);
    });

    it("leaves a failed read to the page instead of failing the navigation", async () => {
        const clients = clientsAnswering(() => Promise.reject(new ApiProblem(404, {})));
        await expect(startPageData(clients, [read(appContracts.listProjects)])).resolves.toBeUndefined();
        expect(clients.queryClient.getQueryState(keys.of(appContracts.listProjects, {}))?.status).toBe("error");
    });
});
