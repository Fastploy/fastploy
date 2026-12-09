import type { BoundRoute } from "@/api/bind";
import type { UserSession } from "@/shared/model/sim-session.model";
import { mapError } from "../problem";

type Context = Parameters<BoundRoute["handle"]>[0];

export async function runRoute(
    route: BoundRoute,
    session: Partial<UserSession>,
    context: Partial<Omit<Context, "identity">> & { request: Request },
) {
    try {
        return (await route.handle({
            identity: { type: "session", session: session as UserSession },
            params: {},
            query: {},
            body: undefined,
            resolved: {},
            operatorTransaction: () => Promise.reject(new Error("Not an operator route.")),
            setCookie: () => undefined,
            ...context,
        })) as Response;
    } catch (error) {
        return mapError(error, "test-request");
    }
}
