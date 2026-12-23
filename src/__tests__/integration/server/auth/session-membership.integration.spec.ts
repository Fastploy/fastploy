import { createPrismaTestContext, createTestOrganizationAndCompute } from "@/__tests__/prisma-test.utils";
import userSessionService from "@/server/auth/user-session.service";
import type { UserSession } from "@/shared/model/sim-session.model";
import { required } from "@/shared/utils/required.utils";

type AuthSession = NonNullable<Parameters<typeof userSessionService.getFromSession>[0]>;

/** What a request may do, from the rows of the person, the session, the membership and its group. */
describe("the Organization and group a session acts with", () => {
    const ctx = createPrismaTestContext("session-membership");
    const db = () => ctx.getDataAccess().client;

    /** A person in an older and a newer Organization, limited by a group in the first alone, their session in it. */
    async function seed() {
        const [older, newer] = [
            (await createTestOrganizationAndCompute("older")).organization,
            (await createTestOrganizationAndCompute("newer")).organization,
        ];
        const user = await db().user.create({
            data: { id: crypto.randomUUID(), email: "member@example.com", name: "Member", emailVerified: true },
        });
        const project = await db().project.create({ data: { name: "Shop", organizationId: older.id } });
        const group = await db().userGroup.create({
            data: {
                name: "Shop only",
                organizationId: older.id,
                canAccessBackups: true,
                roleProjectPermissions: { create: { projectId: project.id, readApps: true } },
            },
        });
        const join = (organizationId: string, joined: string, data: { role: string; userGroupId?: string }) =>
            db().member.create({
                data: {
                    id: crypto.randomUUID(),
                    organizationId,
                    userId: user.id,
                    createdAt: new Date(joined),
                    ...data,
                },
            });
        await join(older.id, "2026-01-01", { role: "member", userGroupId: group.id });
        await join(newer.id, "2026-02-01", { role: "owner" });
        const stored = await db().session.create({
            data: {
                id: crypto.randomUUID(),
                token: crypto.randomUUID(),
                userId: user.id,
                activeOrganizationId: older.id,
                expiresAt: new Date(Date.now() + 86_400_000),
                createdAt: new Date(),
                updatedAt: new Date(),
            },
        });
        /** The session as Better Auth reads it at the start of each request. */
        const read = async () =>
            ({
                user: await db().user.findUniqueOrThrow({ where: { id: user.id } }),
                session: await db().session.findUniqueOrThrow({ where: { id: stored.id } }),
            }) as unknown as AuthSession;
        return { user, older, newer, project, group, stored, read };
    }

    it("acts in the active Organization with the role and group of that membership", async () => {
        const { older, project, group, read } = await seed();
        const session = await read();
        const { result, queries } = await ctx.recordQueries(() => userSessionService.getFromSession(session));
        expect(result).toMatchObject({
            organizationId: older.id,
            organizationRole: "member",
            userGroup: {
                id: group.id,
                canAccessBackups: true,
                roleProjectPermissions: [{ projectId: project.id, readApps: true, writeApps: false }],
            },
        });
        expect(queries.filter((query) => query.includes('FROM "public"."member"'))).toHaveLength(1);
    });

    it("gives a group with every Project each Project of its Organization", async () => {
        const { older, newer, project, group, read } = await seed();
        await db().userGroup.update({ where: { id: group.id }, data: { everyProject: true } });
        const added = await db().project.create({ data: { name: "Blog", organizationId: older.id } });
        await db().project.create({ data: { name: "Not ours", organizationId: newer.id } });
        const session = await userSessionService.getFromSession(await read());
        const allowed = required(session?.userGroup).roleProjectPermissions;
        expect(allowed.map(({ projectId }) => projectId).toSorted()).toEqual([project.id, added.id].toSorted());
        expect(allowed.every(({ writeApps, createApps }) => writeApps && !createApps)).toBe(true);
    });

    it("acts without a group for a membership that has none", async () => {
        const { newer, stored, read } = await seed();
        await db().session.update({ where: { id: stored.id }, data: { activeOrganizationId: newer.id } });
        const session = await userSessionService.getFromSession(await read());
        expect(session).toMatchObject({ organizationId: newer.id, organizationRole: "owner" });
        expect(session?.userGroup).toBeUndefined();
    });

    it("lets a banned person act nowhere, even one banned after the session was read", async () => {
        const { user, older, read } = await seed();
        const before = await read();
        const inOlder = required(await userSessionService.getFromSession(before));
        await db().user.update({ where: { id: user.id }, data: { banned: true } });
        expect(await userSessionService.getFromSession(before)).toBeNull();
        expect(await userSessionService.getFromSession(before, { recheck: true })).toBeNull();
        expect(await userSessionService.getFromSession(await read())).toBeNull();
        expect(await userSessionService.inOrganization({ ...inOlder, organizationId: "other" }, older.id)).toBeNull();
    });

    it("moves on from a suspended Organization, except on a recheck, and acts nowhere once all are", async () => {
        const { older, newer, stored, read } = await seed();
        await db().organization.update({ where: { id: older.id }, data: { platformStatus: "SUSPENDED" } });
        expect(await userSessionService.getFromSession(await read(), { recheck: true })).toBeNull();
        const moved = await userSessionService.getFromSession(await read());
        // Its own role and group there, not those of the suspended one.
        expect(moved).toMatchObject({ organizationId: newer.id, organizationRole: "owner" });
        expect(moved?.userGroup).toBeUndefined();
        expect(await db().session.findUnique({ where: { id: stored.id } })).toMatchObject({
            activeOrganizationId: newer.id,
        });
        await db().organization.update({ where: { id: newer.id }, data: { platformStatus: "SUSPENDED" } });
        expect(await userSessionService.getFromSession(await read())).toBeNull();
    });

    it("keeps an Organization switched to while the session was read, with the group of that membership", async () => {
        const { older, newer, group, stored, read } = await seed();
        await db().session.update({ where: { id: stored.id }, data: { activeOrganizationId: null } });
        const beforeSwitch = await read();
        await db().session.update({ where: { id: stored.id }, data: { activeOrganizationId: newer.id } });
        const switched = await userSessionService.getFromSession(beforeSwitch);
        expect(switched).toMatchObject({ organizationId: newer.id, organizationRole: "owner" });
        expect(switched?.userGroup).toBeUndefined();

        await db().session.update({ where: { id: stored.id }, data: { activeOrganizationId: null } });
        expect(await userSessionService.getFromSession(await read())).toMatchObject({
            organizationId: older.id,
            userGroup: { id: group.id },
        });
    });

    it("answers for another Organization with that membership's role and group, and for one of others' not", async () => {
        const { older, newer, group, stored, read } = await seed();
        await db().session.update({ where: { id: stored.id }, data: { activeOrganizationId: newer.id } });
        const session = required(await userSessionService.getFromSession(await read())) as UserSession;
        expect(await userSessionService.inOrganization(session, older.id)).toMatchObject({
            organizationId: older.id,
            organizationRole: "member",
            userGroup: { id: group.id },
        });
        const { organization: foreign } = await createTestOrganizationAndCompute("foreign");
        expect(await userSessionService.inOrganization(session, foreign.id)).toBeNull();
        await db().organization.update({ where: { id: older.id }, data: { platformStatus: "SUSPENDED" } });
        expect(await userSessionService.inOrganization(session, older.id)).toBeNull();
    });
});
