import userSessionService from "@/server/auth/user-session.service";
import { getIdentityFromApiKeyHeader } from "@/server/utils/requester-identity.utils";
import type { RequesterIdentity } from "@/server/utils/shared-authorization.utils";
import { authModes, type Contract } from "@/shared/api/contract";
import type { AuthenticatedIdentity, PlatformSession } from "@/shared/model/platform-session.model";
import { isPlatformRole } from "@/shared/utils/platform-role.utils";

/** The `Set-Cookie` values go back either way: a refreshed session, or Better Auth clearing one that ended. */
export type Identification = {
    identity: RequesterIdentity | null;
    setCookie: string[];
    operator?: PlatformSession;
};

const NOBODY: Identification = { identity: null, setCookie: [] };

/**
 * A Bearer key ignores cookies. Only a `GET` may read the session from the cookie cache: a change reads the database,
 * so a revoked session cannot act. Operators need no membership: they work across Organizations.
 */
export async function identify(request: Request, contract: Contract): Promise<Identification> {
    const modes = authModes(contract);
    const operator = contract.access.kind === "platform";
    // Streams and downloads read the database: a revoked session must not keep reading them.
    const cache = contract.method === "GET" && contract.cache !== false && (contract.kind ?? "json") === "json";
    const authorization = request.headers.get("authorization");
    if (authorization !== null) {
        if (!modes.includes("apiKey") || operator) return NOBODY;
        const identity = await getIdentityFromApiKeyHeader(authorization, request.headers.get("user-agent"));
        return { identity, setCookie: [] };
    }
    if (!modes.includes("session")) return NOBODY;
    const operatorRead = operator ? await userSessionService.readOperatorWithHeaders(request.headers) : undefined;
    const read = operatorRead ?? (await userSessionService.readWithHeaders(request.headers, { cache }));
    // Someone with no ACTIVE membership, such as an operator, may still ask who they are.
    const person =
        !read.session && contract.access.kind === "signedIn" && contract.access.withoutOrganization
            ? await userSessionService.readOperatorWithHeaders(request.headers)
            : read;
    return {
        identity: person.session && { type: "session", session: person.session },
        setCookie: cookiesOf([read, person], cache && !operator),
        ...(operatorRead ? { operator: operatorOf(operatorRead.person) } : {}),
    };
}

/** Better Auth's cookie cache of the session, `better-auth.session_data`, with `__Secure-` in production. */
const SESSION_CACHE_COOKIE = /^(?:__Secure-)?[\w-]+\.session_data=([^;]*)/;

/** The reads' `Set-Cookie` values, each once; only a read from the cookie cache may refresh that cache. */
function cookiesOf(reads: { setCookie: string[] }[], fromCache: boolean) {
    const setCookie = [...new Set(reads)].flatMap((read) => read.setCookie);
    return fromCache ? setCookie : withoutCacheRefresh(setCookie);
}

/**
 * A read that checks the session in the database leaves the cookie cache alone, unless it clears it. Such a read can
 * answer after a newer one: a stream sends its headers only once its first state is ready, so a cache it wrote from
 * the session it read before an Organization switch would undo the switch for every cached read after it.
 */
function withoutCacheRefresh(setCookie: string[]) {
    return setCookie.filter((cookie) => {
        const cache = SESSION_CACHE_COOKIE.exec(cookie);
        return !cache || cache[1] === "" || /;\s*max-age=0(?:;|$)/i.test(cookie);
    });
}

function operatorOf(person: AuthenticatedIdentity | undefined): PlatformSession | undefined {
    return person && isPlatformRole(person.role) ? { ...person, role: person.role } : undefined;
}
