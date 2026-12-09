import { readFile } from "node:fs/promises";
import path from "node:path";
import { createPrismaTestContext, createTestOrganizationAndCompute } from "@/__tests__/prisma-test.utils";
import userService from "@/server/auth/user.service";
import userGroupService from "@/server/auth/user-group.service";
import { ADMIN_ACCESS, memberGroupName } from "@/shared/model/role-extended.model";

const MIGRATION = path.join(process.cwd(), "prisma/migrations/20261124120000_member_role/migration.sql");

/** Runs the migration again, statement by statement, on data written in the shape before it. */
async function runMigration(execute: (statement: string) => Promise<unknown>) {
    const sql = await readFile(MIGRATION, "utf8");
    const statements = sql
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("--"))
        .join("\n")
        .split(/;\s*$/m)
        .map((statement) => statement.trim())
        .filter(Boolean);
    for (const statement of statements) await execute(statement);
}

describe("One role model for Organization admins", () => {
    const ctx = createPrismaTestContext("member-role");
    const db = () => ctx.getDataAccess().client;

    async function person(email: string) {
        return db().user.create({ data: { id: crypto.randomUUID(), email, name: email, emailVerified: true } });
    }

    async function join(organizationId: string, userId: string, role: string, userGroupId: string | null = null) {
        return db().member.create({
            data: { id: crypto.randomUUID(), organizationId, userId, role, userGroupId, createdAt: new Date() },
        });
    }

    describe("the migration", () => {
        it("turns the admin group into the admin role and gives every Organization the Member group", async () => {
            const { organization } = await createTestOrganizationAndCompute("old-shape");
            const other = await createTestOrganizationAndCompute("no-groups");
            const admins = await db().userGroup.create({
                data: { organizationId: organization.id, name: "admin", canAccessBackups: true },
            });
            const developers = await db().userGroup.create({
                data: { organizationId: organization.id, name: "Developers" },
            });
            const ownerUser = await person("owner@example.com");
            const adminUser = await person("admin@example.com");
            const developerUser = await person("dev@example.com");
            const operatorMadeAdmin = await person("ops@example.com");
            await join(organization.id, ownerUser.id, "owner", admins.id);
            await join(organization.id, adminUser.id, "member", admins.id);
            await join(organization.id, developerUser.id, "member", developers.id);
            await join(organization.id, operatorMadeAdmin.id, "admin", developers.id);
            await db().invitation.create({
                data: {
                    id: crypto.randomUUID(),
                    organizationId: organization.id,
                    email: "new-admin@example.com",
                    role: "member",
                    userGroupId: admins.id,
                    inviterId: ownerUser.id,
                    expiresAt: new Date(Date.now() + 60_000),
                    createdAt: new Date(),
                },
            });

            await runMigration((statement) => db().$executeRawUnsafe(statement));

            const members = await db().member.findMany({
                where: { organizationId: organization.id },
                include: { user: true },
            });
            const byEmail = Object.fromEntries(members.map((member) => [member.user.email, member]));
            expect(byEmail["owner@example.com"]).toMatchObject({ role: "owner", userGroupId: null });
            expect(byEmail["admin@example.com"]).toMatchObject({ role: "admin", userGroupId: null });
            expect(byEmail["ops@example.com"]).toMatchObject({ role: "admin", userGroupId: null });
            expect(byEmail["dev@example.com"]).toMatchObject({ role: "member", userGroupId: developers.id });
            expect(await db().userGroup.count({ where: { name: "admin" } })).toBe(0);
            expect(await db().invitation.findFirstOrThrow({ where: { email: "new-admin@example.com" } })).toMatchObject(
                {
                    role: "admin",
                    userGroupId: null,
                },
            );
            for (const organizationId of [organization.id, other.organization.id]) {
                expect(
                    await db().userGroup.findUniqueOrThrow({
                        where: { organizationId_name: { organizationId, name: memberGroupName } },
                    }),
                ).toMatchObject({ everyProject: true, canAccessBackups: false });
            }
        });

        it("renames custom groups that take a role's name, uniquely, whatever their case", async () => {
            const { organization } = await createTestOrganizationAndCompute("custom-member");
            const organizationId = organization.id;
            const clashing = await Promise.all(
                ["Member", "member", "Admin", "OWNER"].map((name) =>
                    db().userGroup.create({ data: { organizationId, name } }),
                ),
            );
            // The name a careless rename would pick is already taken.
            await db().userGroup.create({ data: { organizationId, name: "Member (custom)" } });

            await runMigration((statement) => db().$executeRawUnsafe(statement));
            await runMigration((statement) => db().$executeRawUnsafe(statement));

            for (const group of clashing) {
                const renamed = await db().userGroup.findUniqueOrThrow({ where: { id: group.id } });
                expect(renamed).toMatchObject({
                    name: `${group.name} (custom ${group.id.slice(0, 8)})`,
                    everyProject: false,
                });
            }
            expect(
                await db().userGroup.count({ where: { organizationId, name: memberGroupName, everyProject: true } }),
            ).toBe(1);
        });
    });

    it("creates an Organization with its owner and the Member group, and no admin group", async () => {
        const { organization, user } = await userService.registerUser("founder@example.com", "a-long-password-1234");

        expect(await db().member.findFirstOrThrow({ where: { userId: user.id } })).toMatchObject({
            role: "owner",
            userGroupId: null,
        });
        expect(
            await db().userGroup.findMany({ where: { organizationId: organization.id }, select: { name: true } }),
        ).toEqual([{ name: memberGroupName }]);
    });

    it("creates an Organization for someone who has none, as registration does, and only then", async () => {
        const { user } = await userService.registerInvitedUser("left-out@example.com", "a-long-password-1234");

        const organization = await userService.createOrganizationForUser(user.id, user.email, " Acme Studio ");

        expect(organization.name).toBe("Acme Studio");
        expect(await db().member.findFirstOrThrow({ where: { userId: user.id } })).toMatchObject({
            organizationId: organization.id,
            role: "owner",
            userGroupId: null,
        });
        expect(
            await db().userGroup.findMany({ where: { organizationId: organization.id }, select: { name: true } }),
        ).toEqual([{ name: memberGroupName }]);
        await expect(userService.createOrganizationForUser(user.id, user.email, "")).rejects.toThrow(
            "You already belong to an Organization.",
        );
    });

    it("lets the Member group read and deploy every Project of its own Organization, new ones included", async () => {
        const { organization } = await userService.registerUser("lead@example.com", "a-long-password-1234");
        const elsewhere = await createTestOrganizationAndCompute("elsewhere");
        const project = await db().project.create({ data: { name: "Shop", organizationId: organization.id } });
        await db().project.create({ data: { name: "Not ours", organizationId: elsewhere.organization.id } });
        const memberUser = await person("member@example.com");
        await join(organization.id, memberUser.id, "member");
        const memberGroup = await userGroupService.getMemberGroup(organization.id);
        await userGroupService.setMemberAccess(organization.id, memberUser.id, memberGroup.id);

        const group = await userGroupService.getRoleByUserMail("member@example.com", organization.id);

        expect(group?.roleProjectPermissions).toEqual([
            expect.objectContaining({
                projectId: project.id,
                readApps: true,
                writeApps: true,
                createApps: false,
                deleteApps: false,
                roleAppPermissions: [],
            }),
        ]);
    });

    describe("changing a member's access", () => {
        async function organizationWithOwner() {
            const { organization, user } = await userService.registerUser(
                `${crypto.randomUUID()}@example.com`,
                "a-long-password-1234",
            );
            return { organizationId: organization.id, ownerId: user.id };
        }

        it("writes Admin as the role, and Member or a custom group as a member's group", async () => {
            const { organizationId } = await organizationWithOwner();
            const target = await person("target@example.com");
            await join(organizationId, target.id, "member");
            const developers = await db().userGroup.create({ data: { organizationId, name: "Developers" } });
            const where = { organizationId_userId: { organizationId, userId: target.id } };

            await userGroupService.setMemberAccess(organizationId, target.id, ADMIN_ACCESS);
            expect(await db().member.findUniqueOrThrow({ where })).toMatchObject({ role: "admin", userGroupId: null });

            await userGroupService.setMemberAccess(organizationId, target.id, developers.id);
            expect(await db().member.findUniqueOrThrow({ where })).toMatchObject({
                role: "member",
                userGroupId: developers.id,
            });
        });

        it("leaves an owner's access alone", async () => {
            const { organizationId, ownerId } = await organizationWithOwner();
            const memberGroup = await userGroupService.getMemberGroup(organizationId);

            await expect(userGroupService.setMemberAccess(organizationId, ownerId, memberGroup.id)).rejects.toThrow(
                "An owner's access can't be changed here.",
            );
        });

        it("keeps at least one owner or admin", async () => {
            const { organizationId, ownerId } = await organizationWithOwner();
            const admin = await person("last-admin@example.com");
            await join(organizationId, admin.id, "admin");
            await db().member.update({
                where: { organizationId_userId: { organizationId, userId: ownerId } },
                data: { role: "member" },
            });
            const memberGroup = await userGroupService.getMemberGroup(organizationId);

            await expect(userGroupService.setMemberAccess(organizationId, admin.id, memberGroup.id)).rejects.toThrow(
                "Keep at least one owner or admin.",
            );
        });

        it("refuses a group of another Organization", async () => {
            const { organizationId } = await organizationWithOwner();
            const other = await organizationWithOwner();
            const target = await person("cross@example.com");
            await join(organizationId, target.id, "member");
            const foreign = await userGroupService.getMemberGroup(other.organizationId);

            await expect(userGroupService.setMemberAccess(organizationId, target.id, foreign.id)).rejects.toThrow(
                "That group no longer exists.",
            );
        });
    });

    it("saves a group that kept an old name, and refuses only a new name that takes a role's", async () => {
        const { organization } = await userService.registerUser("legacy@example.com", "a-long-password-1234");
        const legacy = await db().userGroup.create({ data: { organizationId: organization.id, name: "admins" } });
        await db().userGroup.update({ where: { id: legacy.id }, data: { name: "Admin" } });
        const edit = (name: string) => ({ id: legacy.id, name, canAccessBackups: true, roleProjectPermissions: [] });

        await userGroupService.saveWithPermissions(organization.id, edit("Admin"));
        expect(await db().userGroup.findUniqueOrThrow({ where: { id: legacy.id } })).toMatchObject({
            canAccessBackups: true,
        });
        await expect(userGroupService.saveWithPermissions(organization.id, edit("Owner"))).rejects.toThrow(
            "The name Owner is taken. Choose another.",
        );
    });

    it("keeps role names and the Member group out of custom groups", async () => {
        const { organization } = await userService.registerUser("namer@example.com", "a-long-password-1234");
        const memberGroup = await userGroupService.getMemberGroup(organization.id);
        const group = (name: string, id?: string) => ({
            id,
            name,
            canAccessBackups: false,
            roleProjectPermissions: [],
        });

        for (const name of ["Admin", "member", "Owner"]) {
            await expect(userGroupService.saveWithPermissions(organization.id, group(name))).rejects.toThrow(
                `The name ${name} is taken. Choose another.`,
            );
        }
        await expect(
            userGroupService.saveWithPermissions(organization.id, group("Everyone", memberGroup.id)),
        ).rejects.toThrow("The Member group is built in.");
        expect(await db().userGroup.findUniqueOrThrow({ where: { id: memberGroup.id } })).toMatchObject({
            name: memberGroupName,
            everyProject: true,
        });
    });

    describe("deleting a group", () => {
        it("never deletes the Member group", async () => {
            const { organization } = await userService.registerUser("keeper@example.com", "a-long-password-1234");
            const memberGroup = await userGroupService.getMemberGroup(organization.id);

            await expect(userGroupService.deleteById(organization.id, memberGroup.id)).rejects.toThrow(
                "The Member group is built in.",
            );
            expect(await db().userGroup.count({ where: { id: memberGroup.id } })).toBe(1);
        });

        it("waits for role changes in progress before counting a group's members", async () => {
            const { organization } = await userService.registerUser("locker@example.com", "a-long-password-1234");
            const developers = await db().userGroup.create({
                data: { organizationId: organization.id, name: "Developers" },
            });
            const key = `fastploy:organization-owner:${organization.id}`;
            let release = () => {};
            const held = new Promise<void>((resolve) => {
                release = resolve;
            });
            let locked = () => {};
            const acquired = new Promise<void>((resolve) => {
                locked = resolve;
            });
            const roleChange = db().$transaction(
                async (tx) => {
                    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
                    locked();
                    await held;
                },
                { timeout: 15_000 },
            );
            await acquired;

            let settled = false;
            const deletion = userGroupService.deleteById(organization.id, developers.id).finally(() => {
                settled = true;
            });
            await new Promise((resolve) => setTimeout(resolve, 500));
            expect(settled).toBe(false);

            release();
            await roleChange;
            await deletion;
            expect(await db().userGroup.count({ where: { id: developers.id } })).toBe(0);
        });

        it("refuses a group that members still use, and deletes it once they moved", async () => {
            const { organization } = await userService.registerUser("mover@example.com", "a-long-password-1234");
            const developers = await db().userGroup.create({
                data: { organizationId: organization.id, name: "Developers" },
            });
            const developer = await person("in-use@example.com");
            await join(organization.id, developer.id, "member", developers.id);

            await expect(userGroupService.deleteById(organization.id, developers.id)).rejects.toThrow(
                "1 member is in this group. Give them another group first.",
            );

            const memberGroup = await userGroupService.getMemberGroup(organization.id);
            await userGroupService.setMemberAccess(organization.id, developer.id, memberGroup.id);
            await userGroupService.deleteById(organization.id, developers.id);
            expect(await db().userGroup.count({ where: { id: developers.id } })).toBe(0);
        });
    });
});
