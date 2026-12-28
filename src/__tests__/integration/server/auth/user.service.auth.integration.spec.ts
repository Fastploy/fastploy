import { hashPassword, verifyPassword } from "better-auth/crypto";
import { migrationStatements } from "@/__tests__/migration-test.utils";
import { createPrismaTestContext } from "@/__tests__/prisma-test.utils";
import organizationService from "@/server/auth/organization.service";
import userService from "@/server/auth/user.service";
import userGroupService from "@/server/auth/user-group.service";
import backupPolicyService from "@/server/backups/backup-policy.service";
import containerRegistryConnectionService from "@/server/connections/container-registry-connection.service";
import gitConnectionService from "@/server/connections/git-connection.service";
import objectStorageConnectionService from "@/server/connections/object-storage-connection.service";
import { liveChanges } from "@/server/utils/live-changes.utils";
import { required } from "@/shared/utils/required.utils";

// Saving a Registry connection signs in to the registry first; this spec is about tenancy, not the registry.
vi.mock("@/server/adapters/container-registry.adapter", async (original) => ({
    ...(await original<typeof import("@/server/adapters/container-registry.adapter")>()),
    default: { checkCredentials: vi.fn(async () => undefined) },
}));
// Saving a Git Connection asks GitHub whom its token belongs to; here GitHub accepts it.
vi.mock("undici", async (original) => ({
    ...(await original<typeof import("undici")>()),
    fetch: vi.fn(async () => new Response("{}", { status: 200 })),
}));

describe("UserService Better Auth credentials", () => {
    const ctx = createPrismaTestContext("user-service-better-auth");

    it("seeds one stable development account with the configured password", async () => {
        const previous = {
            enabled: process.env.FP_SEED_DEVELOPMENT_ACCOUNT,
            email: process.env.FP_DEV_ACCOUNT_EMAIL,
            password: process.env.FP_DEV_ACCOUNT_PASSWORD,
        };
        process.env.FP_SEED_DEVELOPMENT_ACCOUNT = "true";
        process.env.FP_DEV_ACCOUNT_EMAIL = "development@example.com";
        process.env.FP_DEV_ACCOUNT_PASSWORD = "development-password";
        try {
            const first = await userService.seedDevelopmentAccount();
            const second = await userService.seedDevelopmentAccount();
            expect(first?.user.id).toBe(second?.user.id);
            expect(first?.organization.id).toBe(second?.organization.id);
            expect(first?.user.emailVerified).toBe(true);
            expect(second?.user.emailVerified).toBe(true);
            expect(await ctx.getDataAccess().client.user.count({ where: { email: "development@example.com" } })).toBe(
                1,
            );
            const account = await ctx.getDataAccess().client.account.findFirstOrThrow({
                where: { userId: first?.user.id, providerId: "credential" },
            });
            expect(await verifyPassword({ hash: required(account.password), password: "development-password" })).toBe(
                true,
            );
            const chosen = await hashPassword("user-chosen-password");
            await ctx.getDataAccess().client.account.update({ where: { id: account.id }, data: { password: chosen } });
            await userService.seedDevelopmentAccount();
            expect(
                (await ctx.getDataAccess().client.account.findUniqueOrThrow({ where: { id: account.id } })).password,
            ).toBe(chosen);
        } finally {
            restoreEnvironment("FP_SEED_DEVELOPMENT_ACCOUNT", previous.enabled);
            restoreEnvironment("FP_DEV_ACCOUNT_EMAIL", previous.email);
            restoreEnvironment("FP_DEV_ACCOUNT_PASSWORD", previous.password);
        }
    });

    it("provisions a native credential account", async () => {
        const { user } = await userService.registerUser("admin@example.com", "initial-password");
        const account = await ctx.getDataAccess().client.account.findFirstOrThrow({
            where: {
                userId: user.id,
                providerId: "credential",
            },
        });

        expect(account.accountId).toBe(user.id);
        expect(account.password).toBeTruthy();
        expect(await verifyPassword({ hash: required(account.password), password: "initial-password" })).toBe(true);
    });

    it("keeps the name entered at sign-up, and names an account made without one after its email's first part", async () => {
        const named = await userService.registerUser("ada@example.com", "initial-password", { name: " Ada Lovelace " });
        expect(named.user.name).toBe("Ada Lovelace");
        const invited = await userService.registerInvitedUser("grace@example.com", "initial-password", {
            name: "Grace Hopper",
        });
        expect(invited.user.name).toBe("Grace Hopper");
        const unnamed = await userService.registerUser("solo.dev@example.com", "initial-password");
        expect(unnamed.user.name).toBe("solo.dev");
    });

    it("names each account its email named after the email's first part, and leaves real names", async () => {
        const client = ctx.getDataAccess().client;
        const byEmail = await client.user.create({
            data: { id: crypto.randomUUID(), email: "named-by-email@example.com", name: "named-by-email@example.com" },
        });
        const named = await client.user.create({
            data: { id: crypto.randomUUID(), email: "named@example.com", name: "Ada Lovelace" },
        });
        for (const statement of await migrationStatements("20270119090000_account_names"))
            await client.$executeRawUnsafe(statement);
        expect((await client.user.findUniqueOrThrow({ where: { id: byEmail.id } })).name).toBe("named-by-email");
        expect((await client.user.findUniqueOrThrow({ where: { id: named.id } })).name).toBe("Ada Lovelace");
    });

    it("names the new Organization after the company entered at sign-up, or after the email without one", async () => {
        const named = await userService.registerUser("founder@example.com", "initial-password", {
            organizationName: " Acme Studio ",
        });
        expect(named.organization.name).toBe("Acme Studio");
        expect(named.organization.slug).toMatch(/^acme-studio-[0-9a-f]{8}$/);
        const unnamed = await userService.registerUser("solo@example.com", "initial-password", {
            organizationName: "  ",
        });
        expect(unnamed.organization.name).toBe("solo's Organization");
        expect(unnamed.organization.slug).toMatch(/^solo-[0-9a-f]{8}$/);
    });

    it("removes only members who aren't admins, and never the last owner", async () => {
        const client = ctx.getDataAccess().client;
        const { user: founder, organization } = await userService.registerUser("owner@example.com", "password-1");
        const join = async (email: string, role: string) => {
            const user = await client.user.create({ data: { id: crypto.randomUUID(), email, name: email } });
            await client.member.create({
                data: {
                    id: crypto.randomUUID(),
                    organizationId: organization.id,
                    userId: user.id,
                    role,
                    createdAt: new Date(),
                },
            });
            return user.id;
        };
        const admin = await join("admin@example.com", "admin");
        const member = await join("member@example.com", "member");

        await expect(userService.removeMember(organization.id, founder.id)).rejects.toThrow(
            "Keep at least one Organization owner.",
        );
        await join("second-owner@example.com", "owner");
        await Promise.all(
            [founder.id, admin].map((userId) =>
                expect(userService.removeMember(organization.id, userId)).rejects.toThrow(
                    "Owners and admins can't be removed here.",
                ),
            ),
        );
        await userService.removeMember(organization.id, member);
        expect(await client.member.count({ where: { organizationId: organization.id } })).toBe(3);
        expect(await client.member.count({ where: { organizationId: organization.id, userId: member } })).toBe(0);
    });

    it("renames an Organization and refreshes every team list that shows a renamed member", async () => {
        const { user, organization } = await userService.registerUser("rename@example.com", "initial-password");
        await organizationService.rename(organization.id, "Renamed team");
        expect(
            (await ctx.getDataAccess().client.organization.findUniqueOrThrow({ where: { id: organization.id } })).name,
        ).toBe("Renamed team");
        const publish = vi.spyOn(liveChanges, "publish");
        await userService.updateUser(user.id, { name: "Ada Lovelace" });
        expect((await ctx.getDataAccess().client.user.findUniqueOrThrow({ where: { id: user.id } })).name).toBe(
            "Ada Lovelace",
        );
        expect(publish).toHaveBeenCalledWith({ topic: "organization", id: organization.id, kind: "members" });
    });

    it("keeps Storage Connections and backup schedules inside their Organization", async () => {
        const first = await createOrganizationResources("backup-first@example.com", "first");
        const second = await createOrganizationResources("backup-second@example.com", "second");
        const firstTarget = await objectStorageConnectionService.save(first.organization.id, {
            name: "First Target",
            endpoint: "https://s3.example.com",
            bucketName: "first",
            region: "us-east-1",
            accessKeyId: "first-access-key",
            secretKey: "first-secret-key",
        });
        const secondTarget = await objectStorageConnectionService.save(second.organization.id, {
            name: "Second Target",
            endpoint: "https://s3.example.com",
            bucketName: "second",
            region: "us-east-1",
            accessKeyId: "second-access-key",
            secretKey: "second-secret-key",
        });

        const visibleTargets = await objectStorageConnectionService.getAll(first.organization.id);
        expect(visibleTargets.map((target) => target.id)).toEqual([firstTarget.id]);
        expect(visibleTargets[0]).toMatchObject({ encryptedAccessKeyId: "", encryptedSecretKey: "" });
        await expect(
            objectStorageConnectionService.getCredentials(second.organization.id, firstTarget.id),
        ).rejects.toThrow();
        await expect(
            backupPolicyService.save(first.organization.id, {
                appId: first.app.id,
                volumeId: first.volume.id,
                storageConnectionId: secondTarget.id,
                name: "Nightly volume",
                kind: "VOLUME",
                schedule: "0 1 * * *",
                enabled: true,
                retentionMode: "COUNT",
                retentionCount: 1,
            }),
        ).rejects.toThrow("Storage Connection not found.");

        await ctx.getDataAccess().client.backupPolicy.create({
            data: {
                organizationId: first.organization.id,
                computeId: first.compute.id,
                environmentId: first.environment.id,
                appId: first.app.id,
                volumeId: first.volume.id,
                storageConnectionId: firstTarget.id,
                name: "Nightly volume",
                kind: "VOLUME",
                schedule: "0 1 * * *",
                retentionMode: "COUNT",
                retentionCount: 1,
                encryptedRecoveryKey: "encrypted",
            },
        });
        await expect(
            objectStorageConnectionService.deleteById(first.organization.id, firstTarget.id, async () => []),
        ).rejects.toThrow("Remove Backup schedules");
    });

    it("keeps Git and registry credentials inside their Organization", async () => {
        const first = await createOrganizationResources("connection-first@example.com", "connection-first");
        const second = await createOrganizationResources("connection-second@example.com", "connection-second");
        const gitConnection = await gitConnectionService.save(first.organization.id, {
            name: "GitHub",
            provider: "GITHUB",
            host: "github.com",
            username: "first-user",
            token: "first-token",
        });
        const { connection: registryConnection } = await containerRegistryConnectionService.save(
            first.organization.id,
            {
                name: "GHCR",
                provider: "GHCR",
                registryHost: "ghcr.io",
                username: "first-user",
                password: "first-password",
            },
        );

        await expect(gitConnectionService.getCredentials(second.organization.id, gitConnection.id)).rejects.toThrow();
        await expect(
            containerRegistryConnectionService.getCredentials(second.organization.id, registryConnection.id),
        ).rejects.toThrow();
        const storedGit = await ctx.getDataAccess().client.gitConnection.findUniqueOrThrow({
            where: { id: gitConnection.id },
        });
        const storedRegistry = await ctx.getDataAccess().client.containerRegistryConnection.findUniqueOrThrow({
            where: { id: registryConnection.id },
        });
        expect(storedGit.encryptedToken).not.toContain("first-token");
        expect(storedRegistry.encryptedPassword).not.toContain("first-password");
        expect((await gitConnectionService.getAll(first.organization.id))[0]?.encryptedToken).toBeNull();
        expect(
            (await containerRegistryConnectionService.getAll(first.organization.id))[0]?.encryptedPassword,
        ).toBeNull();

        await ctx.getDataAccess().client.app.update({
            where: { id: first.app.id },
            data: {
                gitConnectionId: gitConnection.id,
                containerRegistryConnectionId: registryConnection.id,
                sourceType: "CONTAINER",
                containerImageSource: "ghcr.io/first-user/web:1",
            },
        });
        await expect(gitConnectionService.deleteById(first.organization.id, gitConnection.id)).rejects.toThrow(
            /^Can't delete it while these Apps use it: .+ \(.+\)\. Give them another source first\.$/,
        );
        await expect(
            containerRegistryConnectionService.deleteById(first.organization.id, registryConnection.id),
        ).rejects.toThrow("Can't delete it: no other Container Registry covers the image of");
    });

    it("rejects app permission links outside the User Group Project and Organization", async () => {
        const first = await createOrganizationResources("role-first@example.com", "role-first");
        const second = await createOrganizationResources("role-second@example.com", "role-second");

        await expect(
            userGroupService.saveWithPermissions(first.organization.id, {
                name: "Developers",
                canAccessBackups: false,
                roleProjectPermissions: [
                    {
                        projectId: first.project.id,
                        createApps: false,
                        deleteApps: false,
                        writeApps: false,
                        readApps: true,
                        roleAppPermissions: [{ appId: second.app.id, permission: "READ" }],
                    },
                ],
            }),
        ).rejects.toThrow("Choose Apps of this Organization.");
    });

    async function createOrganizationResources(email: string, label: string) {
        const { user, organization } = await userService.registerUser(email, "initial-password");
        const compute = await ctx.getDataAccess().client.compute.create({
            data: { organizationId: organization.id, name: `${label} Compute`, status: "READY" },
        });
        const project = await ctx.getDataAccess().client.project.create({
            data: { organizationId: organization.id, name: `${label} Project` },
        });
        const environment = await ctx.getDataAccess().client.environment.create({
            data: {
                id: crypto.randomUUID(),
                organizationId: organization.id,
                projectId: project.id,
                computeId: compute.id,
                name: "Production",
                slug: "production",
                protected: true,
            },
        });
        const app = await ctx.getDataAccess().client.app.create({
            data: { projectId: project.id, environmentId: environment.id, name: `${label} App` },
        });
        const volume = await ctx.getDataAccess().client.appVolume.create({
            data: {
                appId: app.id,
                containerMountPath: "/data",
                size: 1,
                shareWithOtherApps: false,
            },
        });
        return { user, organization, compute, project, environment, app, volume };
    }

    function restoreEnvironment(key: string, value: string | undefined) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
});
