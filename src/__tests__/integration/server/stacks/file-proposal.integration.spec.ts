const github = vi.hoisted(() => ({
    files: {} as Record<string, string>,
    commitSha: "a".repeat(40),
    repositories: [] as { id: string; name: string; fullName: string; owner: string; defaultBranch: string }[],
}));
vi.mock("@/worker/jobs/stack-deployment-runner.service", () => ({ default: { run: vi.fn(), reconcile: vi.fn() } }));
vi.mock("@/server/connections/github-app.service", async (importOriginal) => {
    const original = (await importOriginal()) as { default: object };
    const { GitHubRequestError } = await import("@/server/adapters/github-app.adapter");
    return {
        default: {
            ...original.default,
            assertRepositorySelection: vi.fn(async () => ({ installation: { installationId: "145980159" } })),
            listRepositories: vi.fn(async () => github.repositories),
            readRepositoryFile: vi.fn(
                async (_organizationId: string, _selection: unknown, _ref: string, path: string) => {
                    const content = github.files[path];
                    if (content === undefined) throw new GitHubRequestError(404);
                    return { content, commitSha: github.commitSha, blobSha: `blob-${path}`, path };
                },
            ),
            sameFolders: vi.fn(async () => false),
        },
    };
});
vi.mock("@/server/adapters/github-app.adapter", async (importOriginal) => {
    const original = (await importOriginal()) as { default: object };
    return {
        ...original,
        default: {
            ...original.default,
            commitFile: vi.fn(async () => undefined),
            createPullRequest: vi.fn(async () => ({ url: "https://github.com/acme/shop/pull/7", number: 7 })),
        },
    };
});

import { parseDocument } from "yaml";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import githubAppAdapter, { GitHubRequestError } from "@/server/adapters/github-app.adapter";
import appService from "@/server/apps/app.service";
import appSourceOwnershipService from "@/server/apps/app-source-ownership.service";
import appVariablesService from "@/server/apps/app-variables.service";
import githubAppService from "@/server/connections/github-app.service";
import fileProposalService from "@/server/stacks/file/file-proposal.service";

import fileStackService from "@/server/stacks/file/file-stack.service";
import stackService from "@/server/stacks/stack.service";
import { EnvVarUtils } from "@/server/utils/env-var.utils";

const file = `# The shop's services.
version: 1
services:
  web:
    public: false
    port: 3000
    replicas: 2 # enough for now
    env:
      MODE: production
    secrets: [STRIPE_SECRET_KEY]
`;

/** A value with a reference, which write-back puts in env as it is. */
const reference = ["$", "{{environment.MODE}}"].join("");

const commitFile = vi.mocked(githubAppAdapter.commitFile);
const createPullRequest = vi.mocked(githubAppAdapter.createPullRequest);
/** The file the latest commit wrote, as YAML. */
const committed = () => commitFile.mock.calls.at(-1)?.[4];

describe("fastploy.yaml without locks", () => {
    const ctx = createPrismaTestContext("file-proposal");
    beforeEach(() => {
        github.files = { "fastploy.yaml": file };
        commitFile.mockClear();
        createPullRequest.mockClear();
    });

    async function linked(autoDeploy?: boolean, sourcePath?: string) {
        const { organization, compute } = await createTestOrganizationAndCompute("proposal");
        const { project, environment } = await createTestProjectAndEnvironment("proposal", organization.id, compute.id);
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
        const stack = await fileStackService.link(organization.id, {
            projectId: project.id,
            environmentId: environment.id,
            githubAppInstallationId: installation.id,
            githubRepositoryId: "42",
            githubRepositoryOwner: "acme",
            githubRepositoryName: "shop",
            gitBranch: "main",
            autoDeploy,
            sourcePath,
        });
        return { organizationId: organization.id, environment, stack, installation };
    }

    /** A Stack whose web runs, applied while it waited for its secret. */
    async function applied() {
        const linkedStack = await linked(false);
        const plan = await fileStackService.planFromGitHub(linkedStack.organizationId, linkedStack.stack.id);
        await fileStackService.apply(linkedStack.organizationId, plan.id);
        const web = await ctx.getDataAccess().client.app.findFirstOrThrow({
            where: { environmentId: linkedStack.environment.id, name: "web" },
        });
        return { ...linkedStack, web };
    }

    it("links Production so a merge applies a safe plan, like every other Environment", async () => {
        const { stack } = await linked();
        expect(stack.autoDeploy).toBe(true);
    });

    it("refuses to link a file path outside the repository, which write-back would commit to", async () => {
        for (const path of [
            "../.github/workflows/x.yaml",
            "/fastploy.yaml",
            "deploy//fastploy.yaml",
            "deploy\\fastploy.yaml",
        ])
            await expect(linked(true, path)).rejects.toThrow("Enter a path inside the repository");
        await expect(linked(true, "./deploy/fastploy.yaml")).resolves.toMatchObject({
            stack: { sourcePath: "./deploy/fastploy.yaml" },
        });
    });

    it("saves overridden fields until the file applies again, which writes its values and clears them", async () => {
        const { organizationId, stack, web } = await applied();
        await expect(appService.save({ id: web.id, replicas: 3 })).rejects.toThrow(
            "Replicas are managed by fastploy.yaml",
        );
        await appSourceOwnershipService.override(web.id, ["replicas", "env.MODE"]);
        await appService.save({ id: web.id, replicas: 3 });
        await appVariablesService.setValues(web.id, { MODE: "maintenance" });
        await stackService.assertVariablesEditable(organizationId, web.id, ["MODE"]);
        const membership = await stackService.getAppMembership(organizationId, web.id);
        expect(membership?.overriddenFields).toEqual(["env.MODE", "replicas"]);
        const workspace = await fileStackService.workspace(organizationId, stack.id, false);
        const member = workspace.members.find(({ serviceName }) => serviceName === "web");
        expect(member?.overriddenFields).toEqual(["env.MODE", "replicas"]);
        // What applying puts back, with the dashboard's value and the file's; a variable shows no value.
        expect(member?.overrides).toEqual([{ key: "env.MODE" }, { key: "replicas", dashboard: "3", file: "2" }]);

        const plan = await fileStackService.planFromGitHub(organizationId, stack.id);
        expect(plan.services.find(({ service }) => service === "web")).toMatchObject({
            action: "update",
            changes: expect.arrayContaining(["replicas: 3 → 2"]),
        });
        await fileStackService.apply(organizationId, plan.id);
        // The latest plan is the file planned again after the apply: nothing left to change.
        const latest = await fileStackService.latestPlan(organizationId, stack.id);
        expect(latest?.id).not.toBe(plan.id);
        expect(latest?.services.find(({ service }) => service === "web")?.action).toBe("unchanged");
        const after = await ctx.getDataAccess().client.app.findUniqueOrThrow({ where: { id: web.id } });
        expect(after.replicas).toBe(2);
        expect(EnvVarUtils.decrypt(after.encryptedVariables).MODE).toBe("production");
        expect((await stackService.getAppMembership(organizationId, web.id))?.overriddenFields).toEqual([]);
        await expect(appService.save({ id: web.id, replicas: 4 })).rejects.toThrow("Replicas are managed");
    });

    it("opens a pull request that writes the App's live values, keeping the file's comments", async () => {
        const { organizationId, web } = await applied();
        await appSourceOwnershipService.override(web.id, ["replicas"]);
        await appService.save({ id: web.id, replicas: 3 });
        const proposal = await fileProposalService.proposeFileChanges(
            organizationId,
            web.id,
            { fields: ["replicas"], mode: "write" },
            "ana@example.com",
        );
        expect(proposal).toEqual({ kind: "pull-request", url: "https://github.com/acme/shop/pull/7", number: 7 });
        expect(committed()).toMatchObject({
            base: "main",
            from: github.commitSha,
            path: "fastploy.yaml",
            blobSha: "blob-fastploy.yaml",
            content: file.replace("replicas: 2 # enough for now", "replicas: 3 # enough for now"),
            message: "Set web's replicas to 3 in fastploy.yaml",
        });
        const [, , , , pullRequest] = createPullRequest.mock.calls[0];
        expect(pullRequest).toMatchObject({
            base: "main",
            head: committed()?.branch,
            title: "Set web's replicas to 3 in fastploy.yaml",
        });
        // "web's" slugs as "webs", not "web-s".
        expect(committed()?.branch).toMatch(/^fastploy\/set-webs-replicas-to-3-in-fastploy-yaml-[0-9a-f]{6}$/);
        expect(pullRequest.body).toContain("on behalf of ana@example.com");
        expect(pullRequest.body).toContain("- Set services.web.replicas to 3");
        // Without the Checks permission no plan check appears, so the body promises none.
        expect(pullRequest.body).not.toContain("plan check");

        vi.mocked(githubAppService.assertRepositorySelection).mockResolvedValueOnce({
            installation: { installationId: "145980159", permissions: { checks: "write" } },
        } as never);
        await appService.save({ id: web.id, replicas: 4 });
        await fileProposalService.proposeFileChanges(
            organizationId,
            web.id,
            { fields: ["replicas"], mode: "write" },
            "ana@example.com",
        );
        expect(createPullRequest.mock.lastCall?.[4].body).toContain(
            "The Fastploy plan check on this pull request says what merging changes.",
        );

        await fileProposalService.proposeFileChanges(
            organizationId,
            web.id,
            { fields: ["env.MODE"], mode: "remove" },
            "ana",
        );
        expect(committed()?.message).toBe("Remove web's MODE from fastploy.yaml");
        expect(parseDocument(committed()?.content ?? "").toJS().services.web.env).toBeUndefined();

        await expect(
            fileProposalService.proposeFileChanges(
                organizationId,
                web.id,
                { fields: ["routes"], mode: "write" },
                "ana",
            ),
        ).rejects.toThrow("fastploy.yaml does not set routes for web.");
    });

    it("writes every override of the Stack in one pull request, and refuses when nothing differs", async () => {
        const { organizationId, stack, web } = await applied();
        await expect(fileProposalService.proposeDriftToFile(organizationId, stack.id, "ana")).rejects.toThrow(
            "Nothing here differs from fastploy.yaml.",
        );
        await appSourceOwnershipService.override(web.id, ["replicas", "env.MODE"]);
        await appService.save({ id: web.id, replicas: 4 });
        await appVariablesService.setValues(web.id, { MODE: reference });
        await fileProposalService.proposeDriftToFile(organizationId, stack.id, "ana");
        expect(createPullRequest).toHaveBeenCalledOnce();
        expect(committed()?.message).toBe("Update web's replicas and MODE in fastploy.yaml");
        expect(parseDocument(committed()?.content ?? "").toJS().services.web).toMatchObject({
            replicas: 4,
            env: { MODE: reference },
        });
    });

    it("never writes a value without a reference: the name moves to secrets and the value stays in Fastploy", async () => {
        const { organizationId, stack, web } = await applied();
        const url = "postgres://shop:hunter2-pa55@db.internal:5432/shop";
        await appSourceOwnershipService.override(web.id, ["env.MODE"]);
        await appVariablesService.setValues(web.id, { MODE: url });
        await fileProposalService.proposeDriftToFile(organizationId, stack.id, "ana");
        const [, , , , pullRequest] = createPullRequest.mock.calls[0];
        expect(committed()?.content).not.toContain("hunter2");
        expect(pullRequest.title).not.toContain("hunter2");
        expect(pullRequest.body).not.toContain("hunter2");
        expect(pullRequest.body).toContain("- MODE moved to secrets; its value stays in Fastploy");
        const written = parseDocument(committed()?.content ?? "").toJS().services.web;
        expect(written.env).toBeUndefined();
        expect(written.secrets).toEqual(["STRIPE_SECRET_KEY", "MODE"]);

        commitFile.mockRejectedValueOnce(new GitHubRequestError(403));
        const edit = await fileProposalService.proposeDriftToFile(organizationId, stack.id, "ana");
        expect(edit).toMatchObject({ kind: "edit" });
        expect(JSON.stringify(edit)).not.toContain("hunter2");
    });

    it("links to GitHub's editor when the GitHub App cannot write, and to the branch when it cannot open pull requests", async () => {
        const { organizationId, web } = await applied();
        commitFile.mockRejectedValueOnce(new GitHubRequestError(403));
        await expect(
            fileProposalService.proposeFileChanges(
                organizationId,
                web.id,
                { fields: ["replicas"], mode: "remove" },
                "ana",
            ),
        ).resolves.toEqual({
            kind: "edit",
            url: "https://github.com/acme/shop/edit/main/fastploy.yaml",
            reason: "Fastploy's GitHub App can't write to acme/shop until someone accepts its new permissions in GitHub. Make the change in GitHub's editor: remove services.web.replicas.",
        });
        expect(createPullRequest).not.toHaveBeenCalled();

        createPullRequest.mockRejectedValueOnce(new GitHubRequestError(403));
        const proposal = await fileProposalService.proposeFileChanges(
            organizationId,
            web.id,
            { fields: ["replicas"], mode: "remove" },
            "ana",
        );
        expect(proposal).toMatchObject({
            kind: "edit",
            url: `https://github.com/acme/shop/compare/main...${committed()?.branch}?expand=1`,
        });

        createPullRequest.mockRejectedValueOnce(new GitHubRequestError(422));
        await expect(
            fileProposalService.proposeFileChanges(
                organizationId,
                web.id,
                { fields: ["replicas"], mode: "remove" },
                "ana",
            ),
        ).rejects.toThrow("GitHub request failed with status 422.");
    });

    it("adds an Environment's export to a repository's default branch, unless it has a fastploy.yaml", async () => {
        const { organizationId, environment, installation } = await applied();
        github.repositories = [
            { id: "77", name: "blog", fullName: "acme/blog", owner: "acme", defaultBranch: "trunk" },
        ];
        await expect(
            fileProposalService.exportEnvironmentToRepository(
                organizationId,
                environment.id,
                { githubAppInstallationId: installation.id, githubRepositoryId: "77" },
                "ana",
            ),
        ).rejects.toThrow("acme/blog already has fastploy.yaml on trunk. Link Production to it instead.");
        github.files = {};
        const proposal = await fileProposalService.exportEnvironmentToRepository(
            organizationId,
            environment.id,
            { githubAppInstallationId: installation.id, githubRepositoryId: "77" },
            "ana",
        );
        expect(proposal.kind).toBe("pull-request");
        expect(commitFile.mock.calls.at(-1)?.slice(1, 4)).toEqual(["77", "acme", "blog"]);
        expect(committed()).toMatchObject({
            base: "trunk",
            path: "fastploy.yaml",
            message: "Add fastploy.yaml for Production",
        });
        expect(committed()?.from).toBeUndefined();
        expect(parseDocument(committed()?.content ?? "").toJS().services.web).toMatchObject({ replicas: 2 });

        commitFile.mockRejectedValueOnce(new GitHubRequestError(403));
        const edit = await fileProposalService.exportEnvironmentToRepository(
            organizationId,
            environment.id,
            { githubAppInstallationId: installation.id, githubRepositoryId: "77" },
            "ana",
        );
        expect(edit).toMatchObject({ kind: "edit" });
        expect(edit.url).toMatch(/^https:\/\/github\.com\/acme\/blog\/new\/trunk\?filename=fastploy\.yaml&value=/);
        await expect(
            fileProposalService.exportEnvironmentToRepository(
                organizationId,
                environment.id,
                { githubAppInstallationId: installation.id, githubRepositoryId: "99" },
                "ana",
            ),
        ).rejects.toThrow("cannot reach that repository");
    });

    it("sets a missing secret, plans again, and applies the safe plan where pushes deploy", async () => {
        const { organizationId, environment, stack } = await linked();
        await fileStackService.planFromGitHub(organizationId, stack.id);
        await expect(
            fileStackService.setMissingSecret(organizationId, stack.id, { service: "web", name: "OTHER", value: "x" }),
        ).rejects.toThrow("The plan does not wait for OTHER on web.");
        // web does not exist yet: the plan applies first, as it waits for the secret anyway.
        await fileStackService.setMissingSecret(organizationId, stack.id, {
            service: "web",
            name: "STRIPE_SECRET_KEY",
            value: "sk_test_value",
        });
        const client = ctx.getDataAccess().client;
        const web = await client.app.findFirstOrThrow({ where: { environmentId: environment.id, name: "web" } });
        expect(EnvVarUtils.decrypt(web.encryptedVariables).STRIPE_SECRET_KEY).toBe("sk_test_value");
        expect((await fileStackService.latestPlan(organizationId, stack.id))?.missingSecrets).toEqual([]);
        expect(await client.stackDeployment.count({ where: { stackId: stack.id } })).toBe(1);
    });

    it("leaves a new service to the plan's review where pushes only plan", async () => {
        const { organizationId, stack } = await linked(false);
        await fileStackService.planFromGitHub(organizationId, stack.id);
        await expect(
            fileStackService.setMissingSecret(organizationId, stack.id, {
                service: "web",
                name: "STRIPE_SECRET_KEY",
                value: "sk_test_value",
            }),
        ).rejects.toThrow("web does not exist yet. Apply the plan: it creates web and waits for its secrets.");
    });
});
