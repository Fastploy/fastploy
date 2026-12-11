import type { UserSession } from "@/shared/model/sim-session.model";
import { CatchUtils } from "@/shared/utils/catch.utils";
import userSessionService from "../auth/user-session.service";

const STREAM_RECHECK_MS = 30_000;
const TERMINAL_RECHECK_MS = 5_000;
const TERMINAL_CHECK_TIMEOUT_MS = 5_000;

type Authorize = (session: UserSession) => boolean | Promise<boolean>;

const openTerminals = new Set<{ organizationId: string; check: () => void }>();

/**
 * A failed check also revokes, so the stream fails closed; a reconnect is a new request and authorizes from scratch.
 * Returns a function that stops the checks.
 */
export function recheckStreamAccess(
    headers: Headers,
    opened: UserSession,
    authorize: Authorize,
    revoke: () => void,
): () => void {
    return watchAccess(headers, opened, authorize, revoke, { everyMs: STREAM_RECHECK_MS }).stop;
}

/**
 * Checked more often than a stream that only reads, on `recheckTerminals` too, and a check without an answer revokes:
 * nothing checks the keys themselves.
 */
export function recheckTerminalAccess(
    headers: Headers,
    opened: UserSession,
    authorize: Authorize,
    revoke: () => void,
): () => void {
    const watch = watchAccess(headers, opened, authorize, revoke, {
        everyMs: TERMINAL_RECHECK_MS,
        timeoutMs: TERMINAL_CHECK_TIMEOUT_MS,
        stopped: () => openTerminals.delete(terminal),
    });
    const terminal = { organizationId: opened.organizationId, check: watch.check };
    openTerminals.add(terminal);
    return watch.stop;
}

/** For a change to an Organization's roles, members or Projects; without one, every open terminal is checked. */
export function recheckTerminals(organizationId?: string) {
    for (const terminal of openTerminals)
        if (!organizationId || terminal.organizationId === organizationId) terminal.check();
}

function watchAccess(
    headers: Headers,
    opened: UserSession,
    authorize: Authorize,
    revoke: () => void,
    options: { everyMs: number; timeoutMs?: number; stopped?: () => void },
) {
    let stopped = false;
    let checking = false;
    let outdated = false;
    const stop = () => {
        stopped = true;
        clearInterval(timer);
        options.stopped?.();
    };
    const stillAllowed = async () => {
        const session = await userSessionService.getFromHeaders(headers, { recheck: true });
        return (
            session?.userId === opened.userId &&
            session.organizationId === opened.organizationId &&
            (await authorize(session))
        );
    };
    const recheck = async () => {
        checking = true;
        let allowed: boolean;
        do {
            outdated = false;
            allowed = await within(stillAllowed(), options.timeoutMs).catch(() => false);
        } while (allowed && outdated && !stopped);
        checking = false;
        if (allowed || stopped) return;
        stop();
        revoke();
    };
    const start = () => CatchUtils.detach(recheck(), "Closing a stream after its viewer lost access failed");
    const timer = setInterval(() => {
        if (!checking) start();
    }, options.everyMs);
    return {
        stop,
        /** A change during a check is not in what that check read, so it reads again. */
        check: () => {
            if (checking) outdated = true;
            else start();
        },
    };
}

function within(check: Promise<boolean>, timeoutMs: number | undefined): Promise<boolean> {
    if (timeoutMs === undefined) return check;
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(false), timeoutMs);
        check.then(resolve, reject).finally(() => clearTimeout(timer));
    });
}
