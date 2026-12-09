import userSessionService from "@/server/auth/user-session.service";
import { requiredPublicOrigin } from "@/server/utils/public-origin.utils";
import { ensureOrgAdmin } from "@/server/utils/shared-authorization.utils";
import type { UserSession } from "@/shared/model/sim-session.model";

export async function callbackAdmin(request: Request, forbiddenUrl: string): Promise<UserSession | Response> {
    const session = await userSessionService.getFromHeaders(request.headers);
    if (!session) {
        const { pathname, search } = new URL(request.url);
        return Response.redirect(
            `${requiredPublicOrigin()}/auth?callbackURL=${encodeURIComponent(pathname + search)}`,
            307,
        );
    }
    try {
        ensureOrgAdmin({ type: "session", session });
    } catch {
        return Response.redirect(forbiddenUrl, 307);
    }
    return session;
}

/** Logged without details that could hold a secret. */
export function callbackFailure<Outcome extends string>(
    error: unknown,
    outcomeOf: (error: unknown) => Outcome | undefined,
    outcomeUrl: (outcome: Outcome | "failed") => string,
    logMessage: string,
) {
    const outcome = outcomeOf(error);
    if (outcome) return Response.redirect(outcomeUrl(outcome), 307);
    console.error(logMessage, error instanceof Error ? error.message : error);
    return Response.redirect(outcomeUrl("failed"), 307);
}
