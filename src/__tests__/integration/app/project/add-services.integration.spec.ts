vi.mock("undici", async (original) =>
    (await import("@/__tests__/fake-registry.utils")).withFakeRegistry(await original()),
);

import type { UserSession } from "@/shared/model/sim-session.model";

const auth = vi.hoisted(() => ({ session: undefined as UserSession | undefined }));

/** GitHub as the GitHub App adapter sees it: the repositories it reaches, and their files. */
const github = vi.hoisted(() => ({
    repositories: [] as {
        id: number;
        name: string;
        full_name: string;
        private: boolean;
        default_branch: string;
        owner: { login: string };
    }[],
    files: new Map<string, string>(),
    branches: [] as string[],
}));
vi.mock("@/server/adapters/github-app.adapter", async (importOriginal) => {
    const original = await importOriginal<typeof import("@/server/adapters/github-app.adapter")>();
    return {
        ...original,
        default: {
            listRepositories: async () => github.repositories,
            listBranches: async () => github.branches.map((name) => ({ name })),
            readRepositoryFile: async (
                _installation: string,
                _id: string,
                owner: string,
                name: string,
                ref: string,
                path: string,
            ) => {
                const content = github.files.get(`${owner}/${name}@${ref}:${path}`);
                if (content === undefined) throw new original.GitHubRequestError(404);
                return { content, blobSha: "blob", commitSha: "c".repeat(40), path };
            },
        },
    };
});

import type { Server } from "node:http";
import { appApiAs } from "@/__tests__/app-api-test.utils";
import { startFakeRegistry } from "@/__tests__/fake-registry.utils";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import appService from "@/server/apps/app.service";
import appVariablesService from "@/server/apps/app-variables.service";
import deploymentService from "@/server/deployments/deployment.service";
import { deliveredVariables } from "@/server/deployments/deployment-variables.utils";
import imagePullService from "@/server/deployments/image-pull.service";
import projectDeploymentService from "@/server/deployments/project-deployment.service";
import { EnvVarUtils } from "@/server/utils/env-var.utils";
import { appContracts } from "@/shared/contracts/app";
import { allTemplates, databaseTemplates } from "@/shared/templates/all.templates";
import { referenceName, referenceVariable } from "@/shared/utils/reference-variable.utils";

const SECRET_NAME = /(PASSWORD|SECRET|TOKEN|_KEY)$/;

/** The New menu's domains, as the signed-in owner calls them. */
const api = appApiAs(() => auth.session);
const createAppFromTemplate = async (
    projectId: string,
    environmentId: string,
    templateName: string,
    deploy = false,
) => {
    const result = await api.call(
        api.client.call(appContracts.createAppsFromTemplate, {
            params: { projectId },
            body: { environmentId, templateName, deploy },
        }),
    );
    return { ...result, data: result.data?.appIds, message: result.data?.message ?? result.message };
};
type TemplateBody = Parameters<typeof api.client.call<typeof appContracts.createAppsFromTemplate>>[1]["body"];
const createAppFromQuickSource = async (projectId: string, environmentId: string, source: object) => {
    const result = await api.call(
        api.client.call(appContracts.createAppFromQuickSource, {
            params: { projectId },
            body: { environmentId, source: source as never },
        }),
    );
    return { ...result, data: result.data?.appId, message: result.data?.message ?? result.message };
};
const listProjectGitHubRepositories = (projectId: string | undefined, installationId: string) =>
    api.call(api.client.call(appContracts.listGitHubRepositories, { query: { installationId, projectId } }));
const linkFileStack = (
    projectId: string,
    body: Parameters<typeof api.client.call<typeof appContracts.linkFileStack>>[1]["body"],
) => api.call(api.client.call(appContracts.linkFileStack, { params: { projectId }, body }));

describe("adding services to an Environment", () => {
    const ctx = createPrismaTestContext("add-services");
    let registry: Server;
    beforeAll(async () => {
        // Docker Hub as the image page reads it: which ports each image exposes.
        registry = await startFakeRegistry({
            hosts: {
                "registry-1.docker.io": {
                    repositories: {
                        "library/redis": { tags: { "7": { ports: ["6379/tcp"] } } },
                        "library/nginx": { tags: { alpine: { ports: ["80/tcp"] } } },
                        "library/rabbitmq": {
                            tags: { "3": { ports: ["4369/tcp", "5671/tcp", "5672/tcp", "15691/tcp", "25672/tcp"] } },
                        },
                    },
                },
            },
        });
    });
    afterAll(() => registry.close());
    let projectId: string;
    let environmentId: string;
    let installationId: string;
    let organizationId: string;

    beforeEach(async () => {
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.app");
        vi.stubEnv("FP_ENCRYPTION_KEY", "k".repeat(64));
        github.repositories = [];
        github.files.clear();
        github.branches = [];
        const { organization, compute } = await createTestOrganizationAndCompute("add");
        const { project, environment } = await createTestProjectAndEnvironment("Shop", organization.id, compute.id);
        projectId = project.id;
        environmentId = environment.id;
        organizationId = organization.id;
        auth.session = {
            userId: "user-1",
            email: "owner@shop.test",
            organizationId: organization.id,
            organizationRole: "owner",
        } as UserSession;
        const installation = await ctx.getDataAccess().client.gitHubAppInstallation.create({
            data: {
                organizationId: organization.id,
                installationId: String(Math.floor(Math.random() * 1e9)),
                accountLogin: "acme",
                accountType: "Organization",
                repositorySelection: "selected",
                permissions: {},
            },
        });
        installationId = installation.id;
    });
    afterEach(() => vi.unstubAllEnvs());

    const apps = () =>
        ctx.getDataAccess().client.app.findMany({
            where: { environmentId },
            select: { id: true, name: true, appType: true, encryptedVariables: true, appPorts: true, domains: true },
            orderBy: { createdAt: "asc" },
        });

    /** A database as the New menu's setup step adds it, with the version and size chosen there. */
    const createDatabase = (body: Omit<TemplateBody, "environmentId">) =>
        api.call(
            api.client.call(appContracts.createAppsFromTemplate, {
                params: { projectId },
                body: { environmentId, ...body },
            }),
        );

    /** What an App referencing `reference` receives when it deploys. */
    async function resolve(reference: string) {
        const web = await appService.save({
            projectId,
            environmentId,
            name: `web-${crypto.randomUUID()}`,
            variables: { VALUE: reference },
        });
        return deliveredVariables(await appService.getExtendedForSnapshot(web.id)).variables.VALUE;
    }

    it.each(databaseTemplates.map(({ name }) => [name] as const))(
        "adds %s with generated credentials that another App reaches by reference",
        async (name) => {
            const result = await createAppFromTemplate(projectId, environmentId, name);
            expect(result).toMatchObject({ status: "success", message: `${name} added` });
            const [database] = await apps();
            expect(database.domains).toEqual([]);
            const offered = database.appType === "REDIS" ? "URL" : "DATABASE_URL";
            const url = await resolve(referenceVariable(referenceName(database), offered));
            const password = Object.entries(EnvVarUtils.decrypt(database.encryptedVariables)).find(([key]) =>
                key.endsWith("PASSWORD"),
            )?.[1];
            expect(password).toMatch(/^[a-f0-9]{32}$/);
            expect(url).toContain(encodeURIComponent(password ?? ""));
            expect(url).toContain(`svc-${database.id}`);
        },
    );

    // Each template in an Environment of its own: one shared Environment made each later App slower to add.
    it.each(allTemplates.map(({ name }) => name))(
        "adds %s, generating each credential anew, with a public address only on the App people open",
        async (name) => {
            const first = await createAppFromTemplate(projectId, environmentId, name);
            const second = await createAppFromTemplate(projectId, environmentId, name);
            expect(first.status, `${name}: ${first.message}`).toBe("success");
            expect(second.status, `${name}: ${second.message}`).toBe("success");
            const created = await apps();
            const [firstIds, secondIds] = [first.data as string[], second.data as string[]];
            const variables = (id: string) =>
                EnvVarUtils.decrypt(created.find((app) => app.id === id)?.encryptedVariables ?? null);
            for (const [index, id] of firstIds.entries()) {
                for (const [key, value] of Object.entries(variables(id)).filter(([key]) => SECRET_NAME.test(key)))
                    if (!value.includes("{")) expect(value, key).not.toBe(variables(secondIds[index])[key]);
                const app = created.find((candidate) => candidate.id === id);
                const opened = index === firstIds.length - 1 && app?.appType === "APP";
                expect(app?.domains.length, app?.name).toBe(opened ? 1 : 0);
            }
        },
    );

    it("deploys a database as it is added when asked", async () => {
        // Its registry resolves Redis's pinned image, and the Compute, which has no Server here, takes the rollout.
        const pin = vi
            .spyOn(imagePullService, "pin")
            .mockImplementation(async (_id, app) => app.containerImageSource ?? "");
        const rollout = vi.spyOn(deploymentService, "createDeployment").mockResolvedValue(undefined as never);
        const result = await createAppFromTemplate(projectId, environmentId, "Redis", true);
        pin.mockRestore();
        rollout.mockRestore();
        expect(result).toMatchObject({ status: "success", message: "Redis added and deploying" });
        const [database] = await apps();
        const deployments = await ctx.getDataAccess().client.appDeployment.findMany({
            where: { appId: database.id },
            select: { trigger: true, status: true },
        });
        expect(deployments).toEqual([{ trigger: "deploy", status: "DEPLOYING" }]);
    });

    it.each(allTemplates.map(({ name }) => name))(
        "leaves nothing to deploy once %s is added and deploying",
        async (name) => {
            const pin = vi
                .spyOn(imagePullService, "pin")
                .mockImplementation(async (_id, app) => app.containerImageSource ?? "");
            const rollout = vi.spyOn(deploymentService, "createDeployment").mockResolvedValue(undefined as never);
            const result = await createAppFromTemplate(projectId, environmentId, name, true);
            pin.mockRestore();
            rollout.mockRestore();
            expect(result.status, result.message).toBe("success");
            const organizationId = auth.session?.organizationId ?? "";
            const appIds = result.data as string[];
            expect(await projectDeploymentService.getPending(organizationId, environmentId, appIds)).toEqual([]);
        },
    );

    it("leaves nothing to deploy once a variable is deleted and added back with its value", async () => {
        const pin = vi
            .spyOn(imagePullService, "pin")
            .mockImplementation(async (_id, app) => app.containerImageSource ?? "");
        const rollout = vi.spyOn(deploymentService, "createDeployment").mockResolvedValue(undefined as never);
        const result = await createAppFromTemplate(projectId, environmentId, "PostgreSQL", true);
        pin.mockRestore();
        rollout.mockRestore();
        const [appId = ""] = result.data as string[];
        const organizationId = auth.session?.organizationId ?? "";
        const stored = await ctx.getDataAccess().client.app.findUniqueOrThrow({ where: { id: appId } });
        const [[name, value] = ["", ""], ...rest] = Object.entries(EnvVarUtils.decrypt(stored.encryptedVariables));
        expect(rest.length).toBeGreaterThan(0);

        await appVariablesService.setValues(appId, { [name]: null });
        expect(await projectDeploymentService.changesOf(organizationId, appId)).toContain("Variables");
        await appVariablesService.setValues(appId, { [name]: value });

        expect(await projectDeploymentService.getPending(organizationId, environmentId, [appId])).toEqual([]);
    });

    it("adds a database on the version and size chosen", async () => {
        const size = { cpuReservation: 1_000, memoryReservation: 2_048, volumeSize: 8_192 };
        const mysql = await createDatabase({ templateName: "MySQL", version: "8.4", size });
        const postgres = await createDatabase({ templateName: "PostgreSQL", version: "19" });
        expect(mysql.status, mysql.message).toBe("success");
        expect(postgres.status, postgres.message).toBe("success");
        const created = await ctx.getDataAccess().client.app.findMany({
            where: { environmentId },
            select: {
                appType: true,
                containerImageSource: true,
                postgresMajor: true,
                cpuReservation: true,
                memoryReservation: true,
                appVolumes: { select: { size: true } },
            },
            orderBy: { createdAt: "asc" },
        });
        expect(created).toMatchObject([
            {
                appType: "MYSQL",
                containerImageSource: expect.stringMatching(/^mysql:8\.4\.\d+@sha256:/),
                cpuReservation: 1_000,
                memoryReservation: 2_048,
                appVolumes: [{ size: 8_192 }],
            },
            // Without a size it reserves the template's, as the dialog's defaults do.
            {
                appType: "POSTGRES",
                postgresMajor: 19,
                cpuReservation: 500,
                memoryReservation: 512,
                appVolumes: [{ size: 10 * 1_024 }],
            },
        ]);
    });

    it("refuses a version the template doesn't offer, a size out of bounds and a Volume below its engine's floor", async () => {
        const size = { cpuReservation: null, memoryReservation: null, volumeSize: 2_048 };
        await expect(createDatabase({ templateName: "MySQL", version: "5.7" })).resolves.toMatchObject({
            status: "error",
            message: "Fastploy runs MySQL 9.7 or MySQL 8.4.",
        });
        await expect(
            createDatabase({ templateName: "Redis", size: { ...size, cpuReservation: 10 } }),
        ).resolves.toMatchObject({ status: "error" });
        await expect(
            createDatabase({ templateName: "Redis", size: { ...size, volumeSize: 64 * 1_024 * 1_024 } }),
        ).resolves.toMatchObject({ status: "error" });
        await expect(createDatabase({ templateName: "PostgreSQL", size })).resolves.toMatchObject({
            status: "error",
            message: "A PostgreSQL Volume needs at least 4 GB.",
        });
        expect(await apps()).toEqual([]);
    });

    it("refuses an unknown template and an Environment of another Project", async () => {
        await expect(createAppFromTemplate(projectId, environmentId, "Nope")).resolves.toMatchObject({
            status: "error",
            message: "That template no longer exists.",
        });
        const other = await createTestProjectAndEnvironment(
            "Other",
            auth.session?.organizationId ?? "",
            (await ctx.getDataAccess().client.compute.findFirstOrThrow()).id,
        );
        await expect(createAppFromTemplate(projectId, other.environment.id, "Redis")).resolves.toMatchObject({
            status: "error",
            message: "Environment not found.",
        });
        expect(await apps()).toEqual([]);
    });

    function repository(name: string, id = 1) {
        github.repositories.push({
            id,
            name,
            full_name: `acme/${name}`,
            private: true,
            default_branch: "main",
            owner: { login: "acme" },
        });
        return { kind: "github", githubAppInstallationId: installationId, githubRepositoryId: String(id) };
    }

    it("adds a repository on its default branch, listening on the port its Dockerfile exposes", async () => {
        github.files.set(
            "acme/api@main:Dockerfile",
            "FROM node:24 AS build\nEXPOSE 9229\nFROM node:24-slim\nEXPOSE 3000\nCMD node server.js\n",
        );
        const result = await createAppFromQuickSource(projectId, environmentId, repository("api"));
        expect(result).toMatchObject({ status: "success", message: "api added" });
        const [app] = await apps();
        expect(app.appPorts.map(({ port }) => port)).toEqual([3000]);
        expect(app.domains).toMatchObject([{ port: 3000 }]);
        const stored = await ctx.getDataAccess().client.app.findUniqueOrThrow({ where: { id: app.id } });
        expect(stored).toMatchObject({
            sourceType: "GITHUB",
            buildMethod: "AUTOMATIC",
            gitBranch: "main",
            githubRepositoryName: "api",
        });
    });

    it("adds a repository on the branch and root directory chosen, reading its Dockerfile there", async () => {
        github.branches = ["feature/search", "main"];
        github.files.set("acme/api@feature/search:apps/web/Dockerfile", "FROM node:24-slim\nEXPOSE 4000\n");
        const source = repository("api");
        const listed = await api.call(
            api.client.call(appContracts.listGitHubBranches, {
                query: {
                    projectId,
                    githubAppInstallationId: installationId,
                    githubRepositoryId: "1",
                    githubRepositoryOwner: "acme",
                    githubRepositoryName: "api",
                },
            }),
        );
        expect(listed).toMatchObject({ status: "success" });
        expect(listed.data?.[0]).toBe("main");

        const refused = await createAppFromQuickSource(projectId, environmentId, { ...source, gitBranch: "gone" });
        expect(refused).toMatchObject({
            status: "error",
            message: "api has no branch gone. Choose one of its branches.",
        });

        const result = await createAppFromQuickSource(projectId, environmentId, {
            ...source,
            gitBranch: "feature/search",
            // Read and stored as apps/web, as App settings store it.
            rootDirectory: "./apps//web/",
        });
        expect(result).toMatchObject({ status: "success", message: "api added" });
        const [app] = await apps();
        expect(app.appPorts.map(({ port }) => port)).toEqual([4000]);
        const stored = await ctx.getDataAccess().client.app.findUniqueOrThrow({ where: { id: app.id } });
        expect(stored).toMatchObject({ gitBranch: "feature/search", rootDirectory: "apps/web" });
    });

    it("changes an added App's branch and root directory as one setting, only to a branch the repository has", async () => {
        github.branches = ["main", "feature/search"];
        await createAppFromQuickSource(projectId, environmentId, repository("api"));
        const [app] = await apps();
        const saveBranch = (gitBranch: string, rootDirectory: string) =>
            api.call(
                api.client.call(appContracts.saveAppBranch, {
                    params: { appId: app.id },
                    body: { gitBranch, rootDirectory },
                }),
            );

        expect(await saveBranch("gone", "")).toMatchObject({ status: "error" });
        expect(await saveBranch("feature/search", "./apps//web/")).toMatchObject({ status: "success" });

        const stored = await ctx.getDataAccess().client.app.findUniqueOrThrow({ where: { id: app.id } });
        expect(stored).toMatchObject({ gitBranch: "feature/search", rootDirectory: "apps/web" });
        const listed = await api.call(api.client.call(appContracts.listAppBranches, { params: { appId: app.id } }));
        expect(listed.data).toEqual(["main", "feature/search"]);
    });

    it("refuses a root directory outside the repository", async () => {
        const result = await createAppFromQuickSource(projectId, environmentId, {
            ...repository("api"),
            rootDirectory: "../etc",
        });
        expect(result).toMatchObject({ status: "error" });
        expect(await apps()).toEqual([]);
    });

    it("keeps port 80 for a repository Railpack builds", async () => {
        await createAppFromQuickSource(projectId, environmentId, repository("site"));
        const [app] = await apps();
        expect(app.appPorts.map(({ port }) => port)).toEqual([80]);
    });

    it("says how to fix a repository the GitHub App no longer reaches, or a removed installation", async () => {
        await expect(
            createAppFromQuickSource(projectId, environmentId, {
                kind: "github",
                githubAppInstallationId: installationId,
                githubRepositoryId: "404",
            }),
        ).resolves.toMatchObject({
            status: "error",
            message: "Fastploy lost access to this repository. Re-share it on GitHub.",
        });
        await ctx
            .getDataAccess()
            .client.gitHubAppInstallation.update({ where: { id: installationId }, data: { removedAt: new Date() } });
        await expect(listProjectGitHubRepositories(projectId, installationId)).resolves.toMatchObject({
            status: "error",
            message:
                "The Fastploy GitHub App was uninstalled from acme. Install it again under Settings, Integrations.",
        });
        expect(await apps()).toEqual([]);
    });

    it("adds a container image and an empty App", async () => {
        await expect(
            createAppFromQuickSource(projectId, environmentId, {
                kind: "image",
                containerImageSource: "ghcr.io/acme/web:1.2",
                port: 3000,
            }),
        ).resolves.toMatchObject({ status: "success", message: "web added" });
        await expect(createAppFromQuickSource(projectId, environmentId, { kind: "empty" })).resolves.toMatchObject({
            status: "success",
        });
        expect((await apps()).map(({ name, domains }) => [name, domains.length])).toEqual([
            ["web", 1],
            ["New App", 0],
        ]);
    });

    it("gives a public address only to images that look like web services, and no port to one that exposes none", async () => {
        const add = (containerImageSource: string, port?: number) =>
            createAppFromQuickSource(projectId, environmentId, { kind: "image", containerImageSource, port });

        for (const image of ["redis:7", "nginx:alpine", "rabbitmq:3"])
            expect((await add(image)).status, image).toBe("success");
        expect((await add("ghcr.io/acme/db:1", 5432)).status).toBe("success");
        expect((await add("ghcr.io/acme/api:1", 8080)).status).toBe("success");
        expect((await add("ghcr.io/acme/worker:1")).status).toBe("success");

        expect(
            (await apps()).map(({ name, appPorts, domains }) => [
                name,
                appPorts.map(({ port }) => port),
                domains.length,
            ]),
        ).toEqual([
            ["redis", [6379], 0],
            ["nginx", [80], 1],
            ["rabbitmq", [4369], 0],
            ["db", [5432], 0],
            ["api", [8080], 1],
            ["worker", [], 0],
        ]);
    });

    it("links a fastploy.yaml only when the repository has one, and says what is missing", async () => {
        repository("shop", 7);
        const link = () =>
            linkFileStack(projectId, {
                environmentId,
                githubAppInstallationId: installationId,
                githubRepositoryId: "7",
                githubRepositoryOwner: "acme",
                githubRepositoryName: "shop",
                gitBranch: "main",
            });
        await expect(link()).resolves.toMatchObject({
            status: "error",
            message: "acme/shop has no fastploy.yaml on main. Add one, or choose another repository.",
        });
        expect(await ctx.getDataAccess().client.stack.count({ where: { environmentId } })).toBe(0);

        github.files.set(
            "acme/shop@main:fastploy.yaml",
            "version: 1\nservices:\n  web:\n    image: nginx:1.27\n    port: 80\n",
        );
        const linked = await link();
        expect(linked.status).toBe("success");
        const draft = await ctx.getDataAccess().client.stackDraft.findFirstOrThrow({
            where: { stackId: (linked.data as { stackId: string }).stackId },
        });
        expect(draft.status).not.toBe("INVALID");
    });

    describe("a first App in a new Project", () => {
        const createProject = (body: { name: string; computeId?: string }) =>
            api.call(api.client.call(appContracts.createProject, { body }));

        it("lists repositories without a Project, then makes the Project on the only Compute, numbering a name that is taken", async () => {
            const source = repository("Shop Project");
            const listed = await listProjectGitHubRepositories(undefined, installationId);
            expect(listed.data?.map(({ name }) => name)).toEqual(["Shop Project"]);

            const first = await createProject({ name: "Shop Project" });
            const second = await createProject({ name: "Shop Project" });

            expect(first.data?.name).toBe("Shop Project 2");
            expect(second.data?.name).toBe("Shop Project 3");
            const db = ctx.getDataAccess().client;
            const environment = await db.environment.findUniqueOrThrow({
                where: { id: first.data?.environmentId ?? "" },
            });
            expect(environment).toMatchObject({ projectId: first.data?.id, type: "PRODUCTION" });
            const created = await createAppFromQuickSource(first.data?.id ?? "", environment.id, source);
            expect(created.status).toBe("success");
            expect(await db.app.count({ where: { projectId: first.data?.id } })).toBe(1);
        });

        it("asks which Compute when the Organization has several, and needs one", async () => {
            const db = ctx.getDataAccess().client;
            const other = await db.compute.create({ data: { organizationId, name: "Other", status: "READY" } });

            await expect(createProject({ name: "web" })).resolves.toMatchObject({
                status: "error",
                message: "Choose the Compute the Project runs on.",
            });
            const created = await createProject({ name: "web", computeId: other.id });
            const environment = await db.environment.findFirstOrThrow({ where: { projectId: created.data?.id } });
            expect(environment.computeId).toBe(other.id);

            await db.environment.deleteMany({ where: { organizationId } });
            await db.compute.deleteMany({ where: { organizationId } });
            await expect(createProject({ name: "api" })).resolves.toMatchObject({
                status: "error",
                message: "Connect a Compute before creating a Project.",
            });
        });

        it("lets only those who create Projects browse repositories and branches without one", async () => {
            repository("shop");
            github.branches = ["main"];
            const branches = () =>
                api.client.call(appContracts.listGitHubBranches, {
                    query: {
                        githubAppInstallationId: installationId,
                        githubRepositoryId: "1",
                        githubRepositoryOwner: "acme",
                        githubRepositoryName: "shop",
                    },
                });
            await expect(branches()).resolves.toEqual(["main"]);

            auth.session = { ...auth.session, organizationRole: "member" } as UserSession;
            const refused = { status: 403, detail: "You don't have access to this." };
            await expect(
                api.client.call(appContracts.listGitHubRepositories, { query: { installationId } }),
            ).rejects.toMatchObject(refused);
            await expect(branches()).rejects.toMatchObject(refused);
        });

        it("removes a Project made for an App that could not be added, and only while it is empty", async () => {
            const db = ctx.getDataAccess().client;
            const discard = (id: string) =>
                api.call(api.client.call(appContracts.discardNewProject, { body: { projectId: id } }));
            const made = await createProject({ name: "web" });
            await expect(discard(made.data?.id ?? "")).resolves.toMatchObject({ status: "success" });
            expect(await db.project.count({ where: { id: made.data?.id } })).toBe(0);
            // Its name is free again.
            await expect(createProject({ name: "web" })).resolves.toMatchObject({ data: { name: "web" } });

            await createAppFromQuickSource(projectId, environmentId, { kind: "empty" });
            await expect(discard(projectId)).resolves.toMatchObject({
                status: "error",
                message: "The Project has Apps; delete it from its menu.",
            });
            expect(await db.project.count({ where: { id: projectId } })).toBe(1);
        });

        it("takes the name of a Project being deleted", async () => {
            const db = ctx.getDataAccess().client;
            const leaving = await createProject({ name: "api" });
            await db.project.update({ where: { id: leaving.data?.id }, data: { deletionRequestedAt: new Date() } });
            await expect(createProject({ name: "api" })).resolves.toMatchObject({ data: { name: "api" } });
        });
    });
});
