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
        setCookie: [...read.setCookie, ...(person === read ? [] : person.setCookie)],
        ...(operatorRead ? { operator: operatorOf(operatorRead.person) } : {}),
    };
}

function operatorOf(person: AuthenticatedIdentity | undefined): PlatformSession | undefined {
    return person && isPlatformRole(person.role) ? { ...person, role: person.role } : undefined;
}
