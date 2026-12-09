import type { UserSession } from "@/shared/model/sim-session.model";
import { CatchUtils } from "@/shared/utils/catch.utils";
import userSessionService from "../auth/user-session.service";

const RECHECK_INTERVAL_MS = 30_000;

/**
 * A failed check also revokes, so the stream fails closed; a reconnect is a new request and authorizes from scratch.
 * Returns a function that stops the checks.
 */
export function recheckStreamAccess(
    headers: Headers,
    opened: UserSession,
    authorize: (session: UserSession) => boolean,
    revoke: () => void,
): () => void {
    let stopped = false;
    let checking = false;
    const stop = () => {
        stopped = true;
        clearInterval(timer);
    };
    const stillAllowed = async () => {
        const session = await userSessionService.getFromHeaders(headers, { recheck: true });
        return (
            session?.userId === opened.userId && session.organizationId === opened.organizationId && authorize(session)
        );
    };
    const recheck = async () => {
        if (checking) return;
        checking = true;
        const allowed = await stillAllowed().catch(() => false);
        checking = false;
        if (allowed || stopped) return;
        stop();
        revoke();
    };
    const timer = setInterval(
        () => CatchUtils.detach(recheck(), "Closing a stream after its viewer lost access failed"),
        RECHECK_INTERVAL_MS,
    );
    return stop;
}
