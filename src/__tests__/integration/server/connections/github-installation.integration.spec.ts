import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import adapter, { GitHubRequestError } from "@/server/adapters/github-app.adapter";
import githubAppService from "@/server/connections/github-app.service";
import service from "@/server/connections/github-installation.service";

describe("GitHub installation lifecycle persistence", () => {
    const ctx = createPrismaTestContext("github-installation-lifecycle");
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });
    it("persists missed uninstall, rejects late unsuspend, and scopes local removal", async () => {
        const { organization } = await createTestOrganizationAndCompute("github-lifecycle");
        const db = ctx.getDataAccess().client;
        const row = await db.gitHubAppInstallation.create({
            data: {
                organizationId: organization.id,
                installationId: "123",
                accountLogin: "proof",
                accountType: "User",
                repositorySelection: "all",
                permissions: {},
            },
        });
        vi.spyOn(adapter, "getInstallation").mockRejectedValue(new GitHubRequestError(404));
        expect((await service.refresh(organization.id))[0].connectionStatus).toBe("removed");
        await githubAppService.updateInstallationStatus("123", null);
        expect((await db.gitHubAppInstallation.findUniqueOrThrow({ where: { id: row.id } })).removedAt).not.toBeNull();
        await expect(service.remove("foreign-org", row.id)).rejects.toThrow("not found");
        expect(await db.gitHubAppInstallation.count()).toBe(1);
        await service.remove(organization.id, row.id);
        expect(await db.gitHubAppInstallation.count()).toBe(0);
    });

    it("moves Apps and Stacks to a reinstall on the same account, and names why a request cannot link", async () => {
        const { organization, compute } = await createTestOrganizationAndCompute("github-reinstall");
        const db = ctx.getDataAccess().client;
        const user = await db.user.create({ data: { id: crypto.randomUUID(), email: "ada@example.com", name: "Ada" } });
        await db.member.create({
            data: { id: crypto.randomUUID(), organizationId: organization.id, userId: user.id, createdAt: new Date() },
        });
        const { project, environment } = await createTestProjectAndEnvironment(
            "reinstall",
            organization.id,
            compute.id,
        );
        const uninstalled = await db.gitHubAppInstallation.create({
            data: {
                organizationId: organization.id,
                installationId: "123",
                accountLogin: "acme",
                accountType: "Organization",
                repositorySelection: "all",
                permissions: {},
                removedAt: new Date(),
            },
        });
        const app = await db.app.create({
            data: {
                name: "web",
                projectId: project.id,
                environmentId: environment.id,
                sourceType: "GITHUB",
                githubAppInstallationId: uninstalled.id,
            },
        });
        const stack = await db.stack.create({
            data: {
                name: "shop",
                organizationId: organization.id,
                projectId: project.id,
                environmentId: environment.id,
                githubAppInstallationId: uninstalled.id,
            },
        });
        vi.spyOn(adapter, "isConfigured").mockReturnValue(true);
        vi.spyOn(adapter, "getAppSlug").mockReturnValue("fastploy");
        vi.spyOn(adapter, "exchangeUserCode").mockResolvedValue("user-token");
        vi.spyOn(adapter, "userOwnsAccount").mockResolvedValue(true);
        vi.spyOn(adapter, "getInstallation").mockResolvedValue({
            id: 456,
            account: { id: 900, login: "acme", type: "Organization" },
            repository_selection: "all",
            permissions: {},
            suspended_at: null,
        } as never);
        const state = async () =>
            new URL(await githubAppService.createInstallUrl(organization.id, user.id)).searchParams.get("state") ?? "";
        const request = { code: "code", installationId: "456", userId: user.id, redirectUri: "https://x.test/cb" };

        const first = await state();
        const linked = await githubAppService.completeInstallation({ ...request, state: first });
        expect((await db.app.findUniqueOrThrow({ where: { id: app.id } })).githubAppInstallationId).toBe(linked.id);
        expect((await db.stack.findUniqueOrThrow({ where: { id: stack.id } })).githubAppInstallationId).toBe(linked.id);
        expect(await db.gitHubAppInstallation.findUnique({ where: { id: uninstalled.id } })).toBeNull();

        await expect(githubAppService.completeInstallation({ ...request, state: first })).rejects.toMatchObject({
            outcome: "expired",
        });
        vi.mocked(adapter.userOwnsAccount).mockResolvedValue(false);
        await expect(githubAppService.completeInstallation({ ...request, state: await state() })).rejects.toMatchObject(
            {
                outcome: "not-yours",
            },
        );
    });

    const repository = (id: number, admin: boolean) => ({ id, permissions: { admin, push: admin, pull: true } });
    it.each([
        ["an owner of the organization", [repository(1, true), repository(2, true)], true],
        ["a member who pushes to its repositories", [repository(1, false), repository(2, false)], false],
        ["an admin of one of its repositories", [repository(1, true)], false],
        ["someone outside it who can read a repository", [repository(2, false)], false],
    ])(
        "links an organization's installation only to who administers all it shares: %s",
        async (_who, theirs, links) => {
            const { organization } = await createTestOrganizationAndCompute("github-owner");
            const db = ctx.getDataAccess().client;
            const user = await db.user.create({
                data: { id: crypto.randomUUID(), email: "ada@example.com", name: "Ada" },
            });
            await db.member.create({
                data: {
                    id: crypto.randomUUID(),
                    organizationId: organization.id,
                    userId: user.id,
                    createdAt: new Date(),
                },
            });
            vi.spyOn(adapter, "isConfigured").mockReturnValue(true);
            vi.spyOn(adapter, "getAppSlug").mockReturnValue("fastploy");
            vi.spyOn(adapter, "exchangeUserCode").mockResolvedValue("user-token");
            vi.spyOn(adapter, "getInstallation").mockResolvedValue({
                id: 456,
                account: { id: 900, login: "acme", type: "Organization" },
                repository_selection: "all",
                permissions: {},
                suspended_at: null,
            });
            vi.spyOn(adapter, "createInstallationToken").mockResolvedValue("installation-token");
            // The installation shares two repositories; GitHub lists what the person may do in each.
            const answers: Record<string, unknown> = {
                "/installation/repositories": { repositories: [{ id: 1 }, { id: 2 }] },
                "/user/installations/456/repositories": { repositories: theirs },
            };
            vi.stubGlobal("fetch", async (url: string) => Response.json(answers[new URL(url).pathname]));
            const state = new URL(await githubAppService.createInstallUrl(organization.id, user.id)).searchParams.get(
                "state",
            );
            const linked = githubAppService.completeInstallation({
                state: state ?? "",
                code: "code",
                installationId: "456",
                userId: user.id,
                redirectUri: "https://x.test/cb",
            });
            if (links) await expect(linked).resolves.toMatchObject({ accountLogin: "acme" });
            else await expect(linked).rejects.toMatchObject({ outcome: "not-yours" });
            expect(await db.gitHubAppInstallation.count()).toBe(links ? 1 : 0);
        },
    );
});
