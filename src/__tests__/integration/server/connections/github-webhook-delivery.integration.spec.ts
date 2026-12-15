import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import appService from "@/server/apps/app.service";
import githubWebhookService from "@/server/connections/github-webhook.service";
import environmentCopyService from "@/server/projects/environment-copy.service";

const sha = "c".repeat(40);
const push = {
    ref: "refs/heads/main",
    after: sha,
    repository: { name: "shop", owner: { login: "acme" } },
    installation: { id: 4242 },
    commits: [{ added: [], modified: ["src/index.ts"], removed: [] }],
    head_commit: { id: sha, message: "ship" },
};

describe("GitHub webhook redelivery", () => {
    const ctx = createPrismaTestContext("github-webhook-delivery");
    afterEach(() => vi.restoreAllMocks());

    async function appsOnTheBranch() {
        const db = ctx.getDataAccess().client;
        const { organization, compute } = await createTestOrganizationAndCompute("github-redelivery");
        const { project, environment } = await createTestProjectAndEnvironment("shop", organization.id, compute.id);
        const installation = await db.gitHubAppInstallation.create({
            data: {
                organizationId: organization.id,
                installationId: "4242",
                accountLogin: "acme",
                accountType: "Organization",
                repositorySelection: "all",
                permissions: {},
            },
        });
        for (const name of ["api", "web"])
            await db.app.create({
                data: {
                    id: name,
                    name,
                    projectId: project.id,
                    environmentId: environment.id,
                    sourceType: "GITHUB",
                    githubAppInstallationId: installation.id,
                    githubRepositoryOwner: "acme",
                    githubRepositoryName: "shop",
                    gitBranch: "main",
                },
            });
        return db;
    }

    it("deploys every App of a failed delivery once when GitHub sends it again", async () => {
        const db = await appsOnTheBranch();
        let apiFailed = false;
        const deploy = vi
            .spyOn(appService, "buildAndDeploy")
            .mockImplementation(async (appId, _force, deploymentId) => {
                if (appId === "api" && !apiFailed) {
                    apiFailed = true;
                    throw new Error("active Restore");
                }
                return deploymentId ?? "";
            });
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        const deliver = () => githubWebhookService.handle({ deliveryId: "guid-1", event: "push", payload: push });

        // api fails and web still deploys; the delivery fails, so GitHub shows it to redeliver.
        await expect(deliver()).rejects.toThrow("1 of 2 Apps could not be deployed.");
        expect(await db.gitHubWebhookDelivery.findUniqueOrThrow({ where: { deliveryId: "guid-1" } })).toMatchObject({
            status: "FAILED",
        });

        await expect(deliver()).resolves.toEqual({ duplicate: false, deployments: 2 });
        // Each App is called again under the same Deployment ID, which reserving returns as it is for web.
        const idsOf = (name: string) => deploy.mock.calls.filter(([appId]) => appId === name).map(([, , id]) => id);
        for (const name of ["api", "web"]) {
            const [first, again] = idsOf(name);
            expect(again).toBe(first);
        }
        expect(await db.gitHubWebhookDelivery.findUniqueOrThrow({ where: { deliveryId: "guid-1" } })).toMatchObject({
            status: "PROCESSED",
            errorMessage: null,
        });

        await expect(deliver()).resolves.toEqual({ duplicate: true, deployments: 0 });
        expect(deploy).toHaveBeenCalledTimes(4);
    });

    it("takes over a delivery a stopped control plane left processing, and only once", async () => {
        const db = await appsOnTheBranch();
        const deploy = vi.spyOn(appService, "buildAndDeploy").mockResolvedValue("deployment");
        await db.gitHubWebhookDelivery.create({ data: { deliveryId: "guid-2", event: "push", status: "PROCESSING" } });
        const deliver = () => githubWebhookService.handle({ deliveryId: "guid-2", event: "push", payload: push });

        await expect(deliver()).resolves.toEqual({ duplicate: true, deployments: 0 });

        await db.$executeRaw`UPDATE "GitHubWebhookDelivery" SET "updatedAt" = now() - interval '1 hour' WHERE "deliveryId" = 'guid-2'`;
        const results = await Promise.all([deliver(), deliver()]);

        expect(results.filter(({ duplicate }) => !duplicate)).toHaveLength(1);
        expect(deploy).toHaveBeenCalledTimes(2);
    });

    it("deploys only the source Environment's Apps after it was duplicated, since the copies don't auto-deploy", async () => {
        const db = await appsOnTheBranch();
        const deploy = vi.spyOn(appService, "buildAndDeploy").mockResolvedValue("deployment");
        const source = await db.environment.findFirstOrThrow({ where: { apps: { some: { id: "web" } } } });
        const copy = await environmentCopyService.duplicate(source.organizationId, source.projectId, source.id, {
            name: "Staging",
            type: "STAGING",
            computeId: source.computeId,
        });
        await expect(
            db.app.findMany({ where: { environmentId: copy.id }, select: { autoDeploy: true } }),
        ).resolves.toEqual([{ autoDeploy: false }, { autoDeploy: false }]);

        await expect(
            githubWebhookService.handle({ deliveryId: "guid-3", event: "push", payload: push }),
        ).resolves.toEqual({ duplicate: false, deployments: 2 });

        expect(deploy.mock.calls.map(([appId]) => appId).sort()).toEqual(["api", "web"]);
    });
});
