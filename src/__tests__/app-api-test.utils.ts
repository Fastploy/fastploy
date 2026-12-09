import { appRoutes } from "@/api/app";
import { createPipeline } from "@/api/pipeline";
import { createApiClient } from "@/shared/api/client";
import { ApiProblem } from "@/shared/api/problem";
import type { UserSession } from "@/shared/model/sim-session.model";

const ORIGIN = "http://dashboard.test";

/**
 * The dashboard's API, `/api/app`, as the given person: every route with its real resolvers, authorization and
 * handlers against the test database, without a session cookie. `call` answers as the dashboard's client does, a
 * problem's detail as the error's `message`, so an integration spec reads what a page would show.
 */
export function appApiAs(session: () => UserSession | undefined) {
    const handle = createPipeline({
        surface: "app",
        routes: appRoutes,
        identify: async () => {
            const current = session();
            return { identity: current ? { type: "session", session: current } : null, setCookie: [] };
        },
    });
    const client = createApiClient({
        origin: ORIGIN,
        fetch: (url, init) => {
            // Set for each request: specs unstub their environment after every test.
            vi.stubEnv("PUBLIC_URL", ORIGIN);
            return handle(new Request(url, init));
        },
        headers: () => ({ origin: ORIGIN }),
    });
    return {
        client,
        async call<T>(request: Promise<T>) {
            try {
                return { status: "success" as const, data: await request, message: undefined };
            } catch (error) {
                if (!(error instanceof ApiProblem)) throw error;
                return { status: "error" as const, data: undefined, message: error.detail };
            }
        },
    };
}
