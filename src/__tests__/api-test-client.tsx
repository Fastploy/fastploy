import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { createApiClient } from "@/shared/api/client";
import { type Contract, surfacePrefix } from "@/shared/api/contract";
import { mapDateSchemaToStringDate } from "@/shared/api/dates";
import { ApiProblem } from "@/shared/api/problem";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { LiveAnnouncer } from "@/web/lib/accessibility/live-announcer";
import { ApiProvider } from "@/web/lib/api/api-provider";

/** What a fake route received: the path parameters and query as strings, and the body as sent. */
type Received = { params: Record<string, string>; query: Record<string, string>; body: unknown };

/** What a fake route answers: its response as the API sends it, an `ApiProblem`, or a function of what it received. */
type Answer = unknown;

type Call = { contract: Contract; params: Record<string, string>; query: Record<string, string>; body: unknown };

const routeOf = (contract: Contract) => `${contract.method} ${surfacePrefix[contract.surface]}${contract.path}`;

/** The path parameters of `pathname` when it is `contract`'s route, as the API's router would read them. */
function paramsOf(contract: Contract, method: string, pathname: string) {
    if (contract.method !== method) return undefined;
    const parts = `${surfacePrefix[contract.surface]}${contract.path}`.split("/").filter(Boolean);
    const segments = pathname.split("/").filter(Boolean);
    if (parts.length !== segments.length) return undefined;
    const params: Record<string, string> = {};
    for (const [index, part] of parts.entries()) {
        const segment = decodeURIComponent(segments[index] ?? "");
        if (part.startsWith(":")) params[part.slice(1)] = segment;
        else if (part !== segment) return undefined;
    }
    return params;
}

/** The fixture as the API would send it, refused when its contract's response could never be that. */
function responseOf(contract: Contract, value: unknown) {
    // A change that answers nothing, as the API sends it: an empty body, which the client reads as undefined.
    if (value === undefined && contract.response.safeParse(undefined).success) return new Response(null);
    const parsed = mapDateSchemaToStringDate(contract.response).safeParse(JSON.parse(JSON.stringify(value ?? null)));
    if (!parsed.success)
        throw new Error(`The fixture for ${routeOf(contract)} does not match its response: ${parsed.error.message}`);
    return parsed.data === undefined ? new Response(null) : Response.json(parsed.data);
}

function problemResponse(problem: ApiProblem) {
    return Response.json(
        {
            type: problem.type,
            title: problem.title ?? "Error",
            status: problem.status,
            detail: problem.detail,
            ...problem.members,
        },
        { status: problem.status, headers: { "content-type": "application/problem+json" } },
    );
}

/**
 * The dashboard's API in a test, with no network: answers by contract, each parsed through the contract's response
 * as the real client parses it, and every change's body through the contract's body. `wrapper` gives hooks and
 * components a fresh `QueryClient`, the fake client, the live announcer and, as the app's root gives them, tooltips.
 */
export function createTestApi() {
    const answers = new Map<Contract, Answer>();
    const calls: Call[] = [];
    const fetch = async (url: RequestInfo | URL, init?: RequestInit) => {
        const { pathname, searchParams } = new URL(String(url), "http://dashboard.test");
        const method = init?.method ?? "GET";
        const matched = [...answers.keys()]
            .map((contract) => ({ contract, params: paramsOf(contract, method, pathname) }))
            .find(({ params }) => params);
        if (!matched?.params) throw new Error(`No fixture answers ${method} ${pathname}.`);
        const { contract, params } = matched;
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
        if (contract.body) contract.body.parse(body);
        const query = Object.fromEntries(searchParams);
        calls.push({ contract, params, query, body });
        const answer = answers.get(contract);
        const value =
            typeof answer === "function"
                ? await (answer as (received: Received) => unknown)({ params, query, body })
                : answer;
        return value instanceof ApiProblem ? problemResponse(value) : responseOf(contract, value);
    };
    /** Makes `contract` answer from now on with a value, an `ApiProblem`, or a function of what it received. */
    function answer(contract: Contract, respond: (received: Received) => unknown): void;
    function answer(contract: Contract, value: Answer): void;
    function answer(contract: Contract, value: Answer) {
        answers.set(contract, value);
    }
    const client = createApiClient({ origin: "", fetch });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    return {
        client,
        queryClient,
        calls,
        answer,
        wrapper: ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={queryClient}>
                <ApiProvider client={client}>
                    <TooltipProvider>
                        <LiveAnnouncer>{children}</LiveAnnouncer>
                    </TooltipProvider>
                </ApiProvider>
            </QueryClientProvider>
        ),
    };
}

type TestProjectAccess = { read: boolean; createApps: boolean; deleteApps: boolean; writeApps: boolean };

/**
 * A `/me` answer for a test: an Organization admin by default, or a member with the Project and App access given.
 * Answer it with `api.answer(appContracts.getMe, testMe(...))`.
 */
export function testMe({
    admin = true,
    projects = {},
    apps = {},
}: {
    admin?: boolean;
    projects?: Record<string, TestProjectAccess>;
    apps?: Record<string, "read" | "write">;
} = {}) {
    return {
        user: { id: "user-1", email: "user@example.test", name: "User", twoFactorEnabled: false },
        organization: { id: "org-1", name: "Acme", role: admin ? "admin" : "member" },
        organizations: [{ id: "org-1", name: "Acme" }],
        platformRole: null,
        can: {
            manageOrganization: admin,
            manageTeam: admin,
            manageIntegrations: admin,
            manageCompute: admin,
            manageDomains: admin,
            accessBackups: admin,
            operator: null,
        },
        projects,
        apps,
    };
}
