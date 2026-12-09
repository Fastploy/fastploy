import type { BoundRoute } from "@/api/bind";
import { createPipeline } from "@/api/pipeline";
import type { UserSession } from "@/shared/model/sim-session.model";

const PUBLIC_ORIGIN = "https://fastploy.example.com";

export const OWNER: UserSession = {
    userId: "user-1",
    email: "owner@example.com",
    organizationId: "org-1",
    organizationRole: "owner",
};

export const MEMBER: UserSession = {
    ...OWNER,
    userId: "user-2",
    email: "member@example.com",
    organizationRole: "member",
};

type Call = { body?: unknown; query?: Record<string, string> };

/** A spec mocks the services, and `@/api/resolvers` where a contract names a resource. */
export function appApi(routes: BoundRoute[], session: UserSession | null = OWNER) {
    vi.stubEnv("PUBLIC_URL", PUBLIC_ORIGIN);
    const handle = createPipeline({
        surface: "app",
        routes,
        identify: async () => ({ identity: session && { type: "session", session }, setCookie: [] }),
    });
    return async (method: "GET" | "POST" | "DELETE", path: string, { body, query }: Call = {}) => {
        const search = query ? `?${new URLSearchParams(query)}` : "";
        const response = await handle(
            new Request(`${PUBLIC_ORIGIN}/api/app${path}${search}`, {
                method,
                headers: {
                    origin: PUBLIC_ORIGIN,
                    ...(method === "POST" ? { "content-type": "application/json" } : {}),
                },
                body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
            }),
        );
        const text = await response.text();
        return { status: response.status, headers: response.headers, json: text ? JSON.parse(text) : undefined };
    };
}
