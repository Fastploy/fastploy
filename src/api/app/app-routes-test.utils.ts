import type { BoundRoute } from "@/api/bind";
import { createPipeline } from "@/api/pipeline";
import type { UserSession } from "@/shared/model/sim-session.model";

const ORIGIN = "https://app.fastploy.test";

export const TEST_SESSION: UserSession = {
    userId: "user-1",
    email: "owner@example.test",
    organizationId: "org-1",
    organizationRole: "owner",
};

/** Mock `@/api/resolvers` and `@/api/authorize` in the spec; the authorization matrix covers who may call what. */
export function appRoutesUnderTest(routes: BoundRoute[], session: UserSession = TEST_SESSION) {
    vi.stubEnv("PUBLIC_URL", ORIGIN);
    const handle = createPipeline({
        surface: "app",
        routes,
        identify: async () => ({ identity: { type: "session", session }, setCookie: [] }),
    });
    return async (method: "GET" | "POST" | "DELETE", path: string, body?: unknown) => {
        const response = await handle(
            new Request(`http://localhost/api/app${path}`, {
                method,
                headers: { origin: ORIGIN, ...(body === undefined ? {} : { "content-type": "application/json" }) },
                body: body === undefined ? undefined : JSON.stringify(body),
            }),
        );
        const text = await response.text();
        return { status: response.status, body: text ? (JSON.parse(text) as unknown) : undefined };
    };
}
