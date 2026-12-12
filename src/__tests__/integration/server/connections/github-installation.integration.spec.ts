import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import adapter, { GitHubRequestError } from "@/server/adapters/github-app.adapter";
import githubAppService from "@/server/connections/github-app.service";
import service from "@/server/connections/github-installation.service";

const connectState = async (organizationId: string, userId: string) =>
    new URL(await githubAppService.createConnectUrl(organizationId, userId, "https://x.test/cb")).searchParams.get(
        "state",
    ) ?? "";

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
        vi.spyOn(adapter, "getClientId").mockReturnValue("Iv1.client");
        vi.spyOn(adapter, "exchangeUserCode").mockResolvedValue("user-token");
        vi.spyOn(adapter, "userOwnsAccount").mockResolvedValue(true);
        vi.spyOn(adapter, "getInstallation").mockResolvedValue({
            id: 456,
            account: { id: 900, login: "acme", type: "Organization" },
            repository_selection: "all",
            permissions: {},
            suspended_at: null,
        } as never);
        const state = () => connectState(organization.id, user.id);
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
            vi.spyOn(adapter, "getClientId").mockReturnValue("Iv1.client");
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
            const linked = githubAppService.completeInstallation({
                state: await connectState(organization.id, user.id),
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

    describe("when GitHub comes back from the person's authorization, without an installation", () => {
        const installation = (id: number, login: string) => ({
            id,
            account: { id: id + 1000, login, type: "Organization" },
            repository_selection: "all",
            permissions: { contents: "read" },
            suspended_at: null,
        });
        /** Each installation shares one repository, which the person administers in the installations `administered` lists. */
        const authorizedAdmin = async (installations: ReturnType<typeof installation>[], administered: number[]) => {
            const { organization } = await createTestOrganizationAndCompute("github-authorize");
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
            vi.spyOn(adapter, "getClientId").mockReturnValue("Iv1.client");
            vi.spyOn(adapter, "getAppSlug").mockReturnValue("fastploy");
            vi.spyOn(adapter, "exchangeUserCode").mockResolvedValue("user-token");
            vi.spyOn(adapter, "createInstallationToken").mockResolvedValue("installation-token");
            vi.stubGlobal("fetch", async (url: string) => {
                const path = new URL(url).pathname;
                if (path === "/user/installations") return Response.json({ installations });
                if (path === "/installation/repositories") return Response.json({ repositories: [{ id: 1 }] });
                const admin = administered.some((id) => path === `/user/installations/${id}/repositories`);
                return Response.json({ repositories: [{ id: 1, permissions: { admin, push: true, pull: true } }] });
            });
            const request = { code: "code", userId: user.id, redirectUri: "https://x.test/cb" };
            return { organization, user, db, request, state: await connectState(organization.id, user.id) };
        };

        it("starts at GitHub's authorization, coming back to the callback with a state", async () => {
            const { organization, user } = await authorizedAdmin([], []);
            const url = new URL(await githubAppService.createConnectUrl(organization.id, user.id, "https://x.test/cb"));
            expect(`${url.origin}${url.pathname}`).toBe("https://github.com/login/oauth/authorize");
            expect(url.searchParams.get("client_id")).toBe("Iv1.client");
            expect(url.searchParams.get("redirect_uri")).toBe("https://x.test/cb");
            expect(url.searchParams.get("state")).toHaveLength(43);
        });

        it("links an organization where the GitHub App is installed already, when the person administers it", async () => {
            const { organization, db, request, state } = await authorizedAdmin(
                [installation(456, "acme"), installation(789, "elsewhere")],
                [456],
            );
            await expect(githubAppService.completeAuthorization({ ...request, state })).resolves.toEqual({});
            const linked = await db.gitHubAppInstallation.findMany({
                select: { installationId: true, organizationId: true },
            });
            expect(linked).toEqual([{ installationId: "456", organizationId: organization.id }]);
            await expect(githubAppService.completeAuthorization({ ...request, state })).rejects.toMatchObject({
                outcome: "expired",
            });
        });

        it("sends someone who administers none of them to install the GitHub App, under a state of its own", async () => {
            const { db, request, state } = await authorizedAdmin([installation(456, "acme")], []);
            const { installUrl } = await githubAppService.completeAuthorization({ ...request, state });
            const install = new URL(installUrl ?? "");
            expect(`${install.origin}${install.pathname}`).toBe("https://github.com/apps/fastploy/installations/new");
            const installState = install.searchParams.get("state") ?? "";
            expect(installState).not.toBe(state);
            expect(await db.gitHubAppInstallation.count()).toBe(0);
            await expect(githubAppService.completeAuthorization({ ...request, state })).rejects.toMatchObject({
                outcome: "expired",
            });

            vi.spyOn(adapter, "getInstallation").mockResolvedValue(installation(321, "ada"));
            vi.spyOn(adapter, "userOwnsAccount").mockResolvedValue(true);
            await expect(
                githubAppService.completeInstallation({ ...request, installationId: "321", state: installState }),
            ).resolves.toMatchObject({ installationId: "321", accountLogin: "ada" });
        });

        it("leaves an installation another Organization has, and one this Organization has, where they are", async () => {
            const { organization, db, request, state } = await authorizedAdmin(
                [installation(456, "acme"), installation(789, "ours")],
                [456, 789],
            );
            const other = await createTestOrganizationAndCompute("github-other");
            const linked = (organizationId: string, installationId: string, accountLogin: string) =>
                db.gitHubAppInstallation.create({
                    data: {
                        organizationId,
                        installationId,
                        accountLogin,
                        accountType: "Organization",
                        repositorySelection: "all",
                        permissions: {},
                    },
                });
            await linked(other.organization.id, "456", "acme");
            await linked(organization.id, "789", "ours");

            const { installUrl } = await githubAppService.completeAuthorization({ ...request, state });
            expect(installUrl).toContain("/installations/new?state=");
            const rows = await db.gitHubAppInstallation.findMany({
                orderBy: { installationId: "asc" },
                select: { installationId: true, organizationId: true },
            });
            expect(rows).toEqual([
                { installationId: "456", organizationId: other.organization.id },
                { installationId: "789", organizationId: organization.id },
            ]);
        });
    });
});
