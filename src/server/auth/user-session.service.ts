import type { Member } from "@prisma/client";
import type { AuthenticatedIdentity } from "@/shared/model/platform-session.model";
import type { UserGroupExtended, UserSession } from "@/shared/model/sim-session.model";
import dataAccess from "../adapters/db.client";
import { noteLogContext } from "../utils/log-context.utils";
import { auth } from "./better-auth";
import userGroupService from "./user-group.service";

/**
 * Its user row is read on every request and carries the admin and two-factor plugin fields, so role, suspension and 2FA
 * need no query of their own.
 */
type AuthSession = NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>>;

type SessionOptions = { recheck?: boolean };

class UserSessionService {
    async getIdentityFromHeaders(headers: Headers): Promise<AuthenticatedIdentity | null> {
        return this.toIdentity((await this.readFromDatabase(headers)).session);
    }

    /**
     * Never from the cookie cache. A read Better Auth may refresh also writes the cookie cache, so this reads without
     * refreshing and reads again to extend only once `updateAge` passed. `extend: false` never extends, as an idle
     * stream's recheck must not.
     */
    async readFromDatabase(headers: Headers, { extend = true }: { extend?: boolean } = {}) {
        const quiet = await auth.api.getSession({
            headers,
            returnHeaders: true,
            query: { disableCookieCache: true, disableRefresh: true },
        });
        if (!extend || !quiet.response || !(await isDueForExtension(quiet.response.session.expiresAt))) {
            return { session: quiet.response, setCookie: quiet.headers.getSetCookie() };
        }
        const extended = await auth.api.getSession({
            headers,
            returnHeaders: true,
            query: { disableCookieCache: true },
        });
        return { session: extended.response, setCookie: extended.headers.getSetCookie() };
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
        // Never the cookie cache: these are the raw routes, streams and sockets, which act on what they read.
        const { session } = await this.readFromDatabase(headers, { extend: options.recheck !== true });
        return this.getFromSession(session, options);
    }

    /**
     * `Set-Cookie` values from the read, such as a refreshed session, must go on the answer. Only `cache` reads may
     * come from the signed session cookie.
     */
    async readWithHeaders(headers: Headers, { cache }: { cache: boolean }) {
        const { headers: answered, response } = await auth.api.getSession({
            headers,
            returnHeaders: true,
            query: { disableCookieCache: !cache },
        });
        return { session: await this.getFromSession(response), setCookie: answered.getSetCookie() };
    }

    /** From the database, without the cookie cache. Needs no membership: operators work across Organizations. */
    async readOperatorWithHeaders(
        headers: Headers,
    ): Promise<{ session: UserSession | null; person?: AuthenticatedIdentity; setCookie: string[] }> {
        const { headers: answered, response } = await auth.api.getSession({
            headers,
            returnHeaders: true,
            query: { disableCookieCache: true },
        });
        const setCookie = answered.getSetCookie();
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
            // The role does not depend on the membership, so both load at once.
            const [member, userGroup] = await Promise.all([
                dataAccess.client.member.findFirst({
                    where: {
                        organizationId,
                        userId: session.user.id,
                        organization: { platformStatus: "ACTIVE" },
                        user: { banned: false },
                    },
                }),
                userGroupService.getRoleByUserMail(session.user.email, organizationId),
            ]);
            if (member) return toUserSession(session, member, userGroup);
        }
        if (recheck) return null;
        const member = await switchToOldestMembership(session);
        if (!member) return null;
        const userGroup = await userGroupService.getRoleByUserMail(session.user.email, member.organizationId);
        return toUserSession(session, member, userGroup);
    }

    async inOrganization(session: UserSession, organizationId: string): Promise<UserSession | null> {
        if (session.organizationId === organizationId) return session;
        const [member, userGroup] = await Promise.all([
            dataAccess.client.member.findFirst({
                where: {
                    organizationId,
                    userId: session.userId,
                    organization: { platformStatus: "ACTIVE" },
                    user: { banned: false },
                },
            }),
            userGroupService.getRoleByUserMail(session.email, organizationId),
        ]);
        if (!member) return null;
        return { ...session, organizationId, organizationRole: member.role, userGroup: userGroup ?? undefined };
    }
}

/**
 * Only while the session still names what this read saw: a cookie-cache read made at sign-in sees none, and a switch
 * that landed meanwhile must not be overwritten.
 */
async function switchToOldestMembership(session: AuthSession) {
    const active = { organization: { platformStatus: "ACTIVE" as const }, user: { banned: false } };
    const member = await dataAccess.client.member.findFirst({
        where: { userId: session.user.id, ...active },
        orderBy: { createdAt: "asc" },
    });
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
    const switched = await dataAccess.client.member.findFirst({
        where: { organizationId: current.activeOrganizationId, userId: session.user.id, ...active },
    });
    return switched ?? member;
}

/** Whether Better Auth would extend a session expiring then: once less than `expiresIn - updateAge` is left. */
async function isDueForExtension(expiresAt: Date) {
    const { expiresIn, updateAge } = (await auth.$context).sessionConfig;
    return expiresAt.getTime() - expiresIn * 1000 + updateAge * 1000 <= Date.now();
}

function platformRoleOf(session: AuthSession) {
    return session.user.role ?? "user";
}

function toUserSession(session: AuthSession, member: Member, userGroup: UserGroupExtended | null): UserSession {
    const role = platformRoleOf(session);
    noteLogContext({ organizationId: member.organizationId });
    return {
        userId: session.user.id,
        email: session.user.email,
        organizationId: member.organizationId,
        organizationRole: member.role,
        platformRole: role === "user" ? undefined : role,
        userGroup: userGroup ?? undefined,
    };
}

const userSessionService = new UserSessionService();
export default userSessionService;
