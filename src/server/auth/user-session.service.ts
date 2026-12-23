import type { Prisma } from "@prisma/client";
import type { AuthenticatedIdentity } from "@/shared/model/platform-session.model";
import type { UserSession } from "@/shared/model/sim-session.model";
import dataAccess from "../adapters/db.client";
import { noteLogContext } from "../utils/log-context.utils";
import { auth } from "./better-auth";
import userGroupService from "./user-group.service";

/**
 * Its user row is read on every request and carries the admin and two-factor plugin fields, so role, suspension and 2FA
 * need no query of their own.
 */
type AuthSession = NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>>;

type Membership = NonNullable<Awaited<ReturnType<typeof userGroupService.getMembership>>>;

/** Neither a suspended Organization nor a banned person gives a session anything. */
const ACTIVE_MEMBER = {
    organization: { platformStatus: "ACTIVE" },
    user: { banned: false },
} satisfies Prisma.MemberWhereInput;

type SessionOptions = { recheck?: boolean };

class UserSessionService {
    async getIdentityFromHeaders(headers: Headers): Promise<AuthenticatedIdentity | null> {
        return this.toIdentity((await this.readFromDatabase(headers)).session);
    }

    /**
     * The session as the database holds it, with the `Set-Cookie` of an extension. Better Auth extends a session only
     * once `updateAge` passed; `extend: false` never does, as an idle stream's recheck must not.
     */
    async readFromDatabase(headers: Headers, { extend = true }: { extend?: boolean } = {}) {
        const read = await auth.api.getSession({
            headers,
            returnHeaders: true,
            ...(extend ? {} : { query: { disableRefresh: true } }),
        });
        return { session: read.response, setCookie: read.headers.getSetCookie() };
    }

    toIdentity(session: AuthSession | null): AuthenticatedIdentity | null {
        if (!session) return null;
        return {
            userId: session.user.id,
            email: session.user.email,
            name: session.user.name,
            role: platformRoleOf(session),
            twoFactorEnabled: session.user.twoFactorEnabled === true,
            sessionId: session.session.id,
        };
    }

    /**
     * A `recheck` of an open connection never extends the session or switches Organization, so an idle tab cannot keep
     * a session alive.
     */
    async getFromHeaders(headers: Headers, options: SessionOptions = {}): Promise<UserSession | null> {
        const { session } = await this.readFromDatabase(headers, { extend: options.recheck !== true });
        return this.getFromSession(session, options);
    }

    /** `Set-Cookie` values from the read, such as an extended session, must go on the answer. */
    async readWithHeaders(headers: Headers) {
        const { session, setCookie } = await this.readFromDatabase(headers);
        return { session: await this.getFromSession(session), setCookie };
    }

    /** Needs no membership: operators work across Organizations. */
    async readOperatorWithHeaders(
        headers: Headers,
    ): Promise<{ session: UserSession | null; person?: AuthenticatedIdentity; setCookie: string[] }> {
        const { session: response, setCookie } = await this.readFromDatabase(headers);
        if (!response || response.user.banned) return { session: null, setCookie };
        const role = platformRoleOf(response);
        return {
            session: {
                userId: response.user.id,
                email: response.user.email,
                organizationId: response.session.activeOrganizationId ?? "",
                organizationRole: "",
                platformRole: role === "user" ? undefined : role,
            },
            person: this.toIdentity(response) ?? undefined,
            setCookie,
        };
    }

    async getFromSession(
        session: AuthSession | null,
        { recheck = false }: SessionOptions = {},
    ): Promise<UserSession | null> {
        if (!session || session.user.banned) return null;
        const organizationId = session.session.activeOrganizationId;
        if (organizationId) {
            const member = await userGroupService.getMembership({
                organizationId,
                userId: session.user.id,
                ...ACTIVE_MEMBER,
            });
            if (member) return toUserSession(session, member);
        }
        if (recheck) return null;
        const member = await switchToOldestMembership(session);
        return member && toUserSession(session, member);
    }

    async inOrganization(session: UserSession, organizationId: string): Promise<UserSession | null> {
        if (session.organizationId === organizationId) return session;
        const member = await userGroupService.getMembership({
            organizationId,
            userId: session.userId,
            ...ACTIVE_MEMBER,
        });
        if (!member) return null;
        const { role: organizationRole, userGroup } = member;
        return { ...session, organizationId, organizationRole, userGroup: userGroup ?? undefined };
    }
}

/**
 * Only while the session still names what this read saw: a switch that landed meanwhile must not be overwritten.
 */
async function switchToOldestMembership(session: AuthSession) {
    const own = { userId: session.user.id, ...ACTIVE_MEMBER };
    const member = await userGroupService.getMembership(own, { createdAt: "asc" });
    if (!member) return null;
    const { count } = await dataAccess.client.session.updateMany({
        where: { token: session.session.token, activeOrganizationId: session.session.activeOrganizationId ?? null },
        data: { activeOrganizationId: member.organizationId },
    });
    if (count > 0) return member;
    const current = await dataAccess.client.session.findFirst({
        where: { token: session.session.token },
        select: { activeOrganizationId: true },
    });
    if (!current?.activeOrganizationId) return member;
    return (await userGroupService.getMembership({ organizationId: current.activeOrganizationId, ...own })) ?? member;
}

function platformRoleOf(session: AuthSession) {
    return session.user.role ?? "user";
}

function toUserSession(session: AuthSession, member: Membership): UserSession {
    const role = platformRoleOf(session);
    noteLogContext({ organizationId: member.organizationId });
    return {
        userId: session.user.id,
        email: session.user.email,
        organizationId: member.organizationId,
        organizationRole: member.role,
        platformRole: role === "user" ? undefined : role,
        userGroup: member.userGroup ?? undefined,
    };
}

const userSessionService = new UserSessionService();
export default userSessionService;
