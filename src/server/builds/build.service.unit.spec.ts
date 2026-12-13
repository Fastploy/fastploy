vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            app: { findMany: vi.fn() },
            appDeployment: { findFirst: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]) },
            computeNode: { findFirst: vi.fn().mockResolvedValue({ id: "server-1" }) },
        },
    },
}));
vi.mock("@/server/builds/registry.service", () => ({
    __esModule: true,
    default: {
        holdsBuild: vi.fn().mockResolvedValue(false),
        takeTurn: vi.fn((_computeId: string, task: () => Promise<unknown>) => task()),
        copyImage: vi.fn(),
        registryHostOf: vi.fn().mockResolvedValue("10.192.0.1:5000"),
    },
}));
vi.mock("@/server/builds/build-queue.service", () => ({
    default: { enqueue: vi.fn(), cancel: vi.fn(), cancelAllForApp: vi.fn() },
}));
vi.mock("@/server/deployments/app-deployment.service", () => ({
    default: { recordBuild: vi.fn(), waitForBuild: vi.fn(), forgetImageReuse: vi.fn() },
}));
vi.mock("@/server/compute/compute-setting.service", () => ({
    default: {
        getString: vi.fn(async (_computeId: string, _name: string, defaultValue?: string) => defaultValue ?? ""),
        getNumber: vi.fn().mockResolvedValue(undefined),
    },
}));
vi.mock("@/server/builds/git.service", () => ({ default: { openGitContext: vi.fn() } }));
vi.mock("@/server/deployments/deployment-logs.service", () => ({ dlog: vi.fn() }));
vi.mock("@/server/connections/zeeli-vault-link.service", () => ({
    default: { valuesForDeployment: vi.fn().mockResolvedValue(undefined) },
}));

import { createTestApp } from "@/__tests__/app-test.utils";
import dataAccess from "@/server/adapters/db.client";
import { appBuildConfigFingerprint } from "@/server/builds/app-build-config.utils";
import buildService from "@/server/builds/build.service";
import buildQueueService from "@/server/builds/build-queue.service";
import gitService, { type InternalGitService } from "@/server/builds/git.service";
import computeSettingService from "@/server/compute/compute-setting.service";
import zeeliVaultLinkService from "@/server/connections/zeeli-vault-link.service";
import appDeploymentService from "@/server/deployments/app-deployment.service";
import { dlog } from "@/server/deployments/deployment-logs.service";
import { ParamService } from "@/server/platform/param.service";
import { dateFormat } from "@/shared/format/date";
import { DeploymentFailedException } from "@/shared/model/service.exception.model";
import registryService from "./registry.service";

const BUILD_NAME = /^b[0-9a-f]{12}$/;
const DIGEST = `sha256:${"a".repeat(64)}`;
const enqueue = () => vi.mocked(buildQueueService.enqueue);
const queued = () => {
    const [, , build] = enqueue().mock.calls[0] ?? [];
    if (!build) throw new Error("Nothing was queued.");
    return build;
};

describe("BuildService.buildApp", () => {
    const dockerfileCheckSpy = vi.fn();

    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(gitService.openGitContext).mockImplementation(async (_app, fn) => {
            const gitContext = Object.assign(Object.create(null), {
                checkIfDockerfileExists: dockerfileCheckSpy,
                latestCommit: vi.fn().mockResolvedValue({ hash: "abc123", message: "feat: test" }),
            }) as InternalGitService;
            return fn(gitContext);
        });
    });

    it("queues a build of its pinned revision without resolving a newer branch head", async () => {
        const pin = vi.fn();
        await buildService.buildApp(
            "pinned-revision",
            createTestApp({ sourceType: "GIT", buildMethod: "DOCKERFILE" }),
            true,
            {
                gitCommitHash: "original-commit",
                gitCommitMessage: "original",
                pin,
            },
        );
        expect(gitService.openGitContext).not.toHaveBeenCalled();
        expect(pin).toHaveBeenCalledWith("original-commit", "original");
        expect(queued().plan.git.commit).toBe("original-commit");
        expect(pin.mock.invocationCallOrder[0]).toBeLessThan(enqueue().mock.invocationCallOrder[0] ?? 0);
    });

    it("runs the image a rollback names while the registry has it, long after its build Job is gone", async () => {
        const app = createTestApp({ sourceType: "GITHUB", buildMethod: "DOCKERFILE" });
        vi.mocked(registryService.holdsBuild).mockResolvedValueOnce(true);
        const pin = vi.fn();

        const result = await buildService.buildApp("rollback-1", app, false, {
            gitCommitHash: "1234567890abcdef",
            gitCommitMessage: "fix: checkout",
            buildJobName: "build-old",
            buildDigest: DIGEST,
            pin,
        });

        // Reused only once the registry is found to hold it: a rollback whose image is gone builds.
        expect(result).toEqual(["build-old", "1234567890abcdef", "fix: checkout", DIGEST, undefined, true]);
        expect(registryService.holdsBuild).toHaveBeenCalledWith(app.environment.computeId, app.id, {
            tag: "build-old",
            digest: DIGEST,
        });
        expect(dlog).toHaveBeenCalledWith("rollback-1", "Running the image of build build-old (commit 1234567).");
        expect(gitService.openGitContext).not.toHaveBeenCalled();
        expect(enqueue()).not.toHaveBeenCalled();
    });

    it.each([
        ["its image is gone", DIGEST],
        ["nothing recorded which image it ran", null],
    ])("builds a rollback's commit again when %s, and says so", async (_why, buildDigest) => {
        const app = createTestApp({ sourceType: "GITHUB", buildMethod: "DOCKERFILE" });

        const [buildName, commit, , image, , reused] = await buildService.buildApp("rollback-2", app, false, {
            gitCommitHash: "1234567890abcdef",
            gitCommitMessage: "fix: checkout",
            buildJobName: "build-old",
            buildDigest,
            pin: vi.fn(),
        });

        expect(dlog).toHaveBeenCalledWith(
            "rollback-2",
            "The image of build build-old is no longer in the registry, so commit 1234567 builds again.",
        );
        // A run before may have reused it; this one does not.
        expect(appDeploymentService.forgetImageReuse).toHaveBeenCalledWith("rollback-2");
        expect([buildName === "build-old", commit, image, reused]).toEqual([
            false,
            "1234567890abcdef",
            null,
            undefined,
        ]);
        expect(enqueue()).toHaveBeenCalledTimes(1);
        expect(queued().plan.git.commit).toBe("1234567890abcdef");
    });

    it("answers the Deployment's own build, still running, after a restart", async () => {
        const builds = vi.spyOn(buildService, "getBuildsForApp").mockResolvedValueOnce([
            {
                name: "retained-job",
                deploymentId: "retry-id",
                status: "RUNNING",
                gitCommit: "original-sha",
                startTime: new Date(),
            },
        ]);
        const result = await buildService.buildApp("retry-id", createTestApp({ sourceType: "GIT" }), true);
        expect(result).toEqual(["retained-job", "original-sha", "", null]);
        expect(gitService.openGitContext).not.toHaveBeenCalled();
        expect(enqueue()).not.toHaveBeenCalled();
        builds.mockRestore();
    });

    describe("reusing an earlier build's image", () => {
        const previous = createTestApp({
            id: "app-1",
            sourceType: "GIT",
            buildMethod: "DOCKERFILE",
            dockerBuildTarget: "production",
            variables: { NEXT_PUBLIC_API_URL: "https://api", DATABASE_URL: "postgres://one" },
        });
        const previousFingerprint = appBuildConfigFingerprint(previous, { NEXT_PUBLIC_API_URL: "https://api" });
        const findFirst = () => vi.mocked(dataAccess.client.appDeployment.findFirst);

        beforeEach(() => {
            vi.mocked(registryService.holdsBuild).mockResolvedValue(true);
            // Only the Deployment the earlier build ran with matches; no build Job is listed any more.
            findFirst().mockImplementation((async ({ where }: { where: Record<string, unknown> }) =>
                where.appId === "app-1" &&
                where.gitCommitHash === "abc123" &&
                where.buildFingerprint === previousFingerprint
                    ? { buildJobName: "previous-build", buildDigest: DIGEST }
                    : null) as never);
        });
        afterEach(() => {
            vi.mocked(registryService.holdsBuild).mockResolvedValue(false);
            findFirst().mockResolvedValue(null);
        });

        it.each([
            ["nothing changed", {}, true],
            ["a variable only the running App reads changed", { DATABASE_URL: "postgres://two" }, true],
            ["a build variable changed", { NEXT_PUBLIC_API_URL: "https://api-2" }, false],
        ] as const)("when %s", async (_change, variables, reused) => {
            const app = createTestApp({ ...previous, variables: { ...previous.variables, ...variables } });

            const result = await buildService.buildApp("new-deployment", app);

            if (reused) {
                expect(result).toEqual(["previous-build", "abc123", "feat: test", DIGEST, previousFingerprint, true]);
                expect(registryService.holdsBuild).toHaveBeenCalledWith(app.environment.computeId, "app-1", {
                    tag: "previous-build",
                    digest: DIGEST,
                });
                expect(enqueue()).not.toHaveBeenCalled();
            } else expect(enqueue()).toHaveBeenCalled();
        });

        it.each([
            ["build settings change", { dockerBuildTarget: "development" }],
            ["names marked Used at build change", { buildVariableNames: ["DATABASE_URL"] }],
        ])("builds again when the %s", async (_change, settings) => {
            await buildService.buildApp("new-deployment", createTestApp({ ...previous, ...settings }));

            expect(enqueue()).toHaveBeenCalled();
            expect(registryService.holdsBuild).not.toHaveBeenCalled();
        });

        it("looks only at earlier Deployments of the App whose build finished", async () => {
            await buildService.buildApp("new-deployment", previous);

            expect(findFirst()).toHaveBeenCalledWith({
                where: {
                    appId: "app-1",
                    id: { not: "new-deployment" },
                    gitCommitHash: "abc123",
                    buildFingerprint: previousFingerprint,
                    buildJobName: { not: null },
                    buildDigest: { not: null },
                    status: { notIn: ["PENDING", "BUILDING"] },
                    OR: [{ failedStage: null }, { failedStage: { not: "BUILD" } }],
                },
                orderBy: { sequence: "desc" },
                select: { buildJobName: true, buildDigest: true },
            });
        });

        it("builds again when the registry no longer has the image", async () => {
            vi.mocked(registryService.holdsBuild).mockResolvedValue(false);

            const [buildName, , , image, fingerprint] = await buildService.buildApp("new-deployment", previous);

            expect(buildName).toMatch(BUILD_NAME);
            expect(image).toBeNull();
            expect(fingerprint).toBe(previousFingerprint);
            expect(dlog).toHaveBeenCalledWith(
                "new-deployment",
                "The image from previous-build is no longer in the registry.",
            );
            expect(enqueue()).toHaveBeenCalled();
        });

        it("never reuses an image when the build is forced", async () => {
            await buildService.buildApp("new-deployment", previous, true);

            expect(findFirst()).not.toHaveBeenCalled();
            expect(enqueue()).toHaveBeenCalled();
        });

        describe("built by another App", () => {
            const builtAt = new Date(Date.now() - 12 * 60_000);
            beforeEach(() => {
                // The App has no build of its own; Staging's App built the same commit and fingerprint, and finished.
                findFirst().mockImplementation((async ({ where }: { where: Record<string, unknown> }) =>
                    typeof where.appId === "object" &&
                    where.buildFingerprint === previousFingerprint &&
                    JSON.stringify(where.status).includes("notIn")
                        ? {
                              appId: "app-staging",
                              buildJobName: "build-staging-1",
                              buildDigest: DIGEST,
                              createdAt: builtAt,
                              app: { name: "web", environment: { name: "staging" } },
                          }
                        : null) as never);
            });
            afterEach(() => vi.mocked(registryService.copyImage).mockReset());

            it("copies its image into the App's own repository under a new build name", async () => {
                const [buildName, commit, , image, fingerprint, reused] = await buildService.buildApp(
                    "new-deployment",
                    previous,
                );

                expect(buildName).toMatch(BUILD_NAME);
                expect([commit, image, fingerprint, reused]).toEqual(["abc123", DIGEST, previousFingerprint, true]);
                expect(findFirst()).toHaveBeenLastCalledWith(
                    expect.objectContaining({
                        where: expect.objectContaining({
                            appId: { not: "app-1" },
                            app: {
                                project: { organizationId: previous.project.organizationId },
                                environment: { computeId: previous.environment.computeId },
                            },
                            gitCommitHash: "abc123",
                            buildFingerprint: previousFingerprint,
                        }),
                    }),
                );
                expect(registryService.holdsBuild).toHaveBeenCalledWith(previous.environment.computeId, "app-staging", {
                    tag: "build-staging-1",
                    digest: DIGEST,
                });
                expect(registryService.copyImage).toHaveBeenCalledWith(
                    previous.environment.computeId,
                    { appId: "app-staging", digest: DIGEST },
                    { appId: "app-1", tag: buildName },
                );
                expect(appDeploymentService.recordBuild).toHaveBeenCalledWith(
                    "new-deployment",
                    { tag: buildName, digest: DIGEST },
                    previousFingerprint,
                    true,
                );
                expect(dlog).toHaveBeenCalledWith(
                    "new-deployment",
                    `Reused the image web in Staging built for abc123 at ${dateFormat("UTC").formatDateTime(builtAt)}; no build.`,
                );
                expect(enqueue()).not.toHaveBeenCalled();
            });

            it("builds when the copy fails, without failing the Deployment", async () => {
                vi.mocked(registryService.copyImage).mockRejectedValueOnce(new Error("blob unknown"));
                const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

                const [, , , image] = await buildService.buildApp("new-deployment", previous);

                expect(image).toBeNull();
                expect(warn).toHaveBeenCalled();
                expect(dlog).toHaveBeenCalledWith(
                    "new-deployment",
                    "Could not copy the image web in Staging built for this commit. Building it.",
                );
                expect(enqueue()).toHaveBeenCalled();
                warn.mockRestore();
            });

            it("builds when the other App's image is gone", async () => {
                vi.mocked(registryService.holdsBuild).mockResolvedValue(false);

                await buildService.buildApp("new-deployment", previous);

                expect(registryService.copyImage).not.toHaveBeenCalled();
                expect(enqueue()).toHaveBeenCalled();
            });
        });

        describe("while another App builds it", () => {
            beforeEach(() => {
                // Nothing finished; Staging's App is building the same commit and fingerprint right now.
                findFirst().mockImplementation((async ({ where }: { where: Record<string, unknown> }) =>
                    typeof where.appId === "object" &&
                    where.buildFingerprint === previousFingerprint &&
                    JSON.stringify(where.status).includes('"in"')
                        ? { id: "deployment-staging", app: { name: "web", environment: { name: "staging" } } }
                        : null) as never);
            });

            it("waits for that build instead of starting another", async () => {
                const result = await buildService.buildApp("new-deployment", previous);

                expect(result).toEqual([null, "abc123", "feat: test", null, previousFingerprint, false]);
                expect(findFirst()).toHaveBeenLastCalledWith({
                    where: {
                        appId: { not: "app-1" },
                        app: {
                            project: { organizationId: previous.project.organizationId },
                            environment: { computeId: previous.environment.computeId },
                        },
                        gitCommitHash: "abc123",
                        buildFingerprint: previousFingerprint,
                        buildJobName: { not: null },
                        status: { in: ["PENDING", "BUILDING"] },
                    },
                    orderBy: { sequence: "asc" },
                    select: { id: true, app: { select: { name: true, environment: { select: { name: true } } } } },
                });
                expect(appDeploymentService.waitForBuild).toHaveBeenCalledWith("new-deployment", "deployment-staging");
                expect(dlog).toHaveBeenCalledWith(
                    "new-deployment",
                    "web in Staging is building abc123 with the same build inputs. Waiting for that build instead of building again.",
                );
                expect(enqueue()).not.toHaveBeenCalled();
                expect(appDeploymentService.recordBuild).not.toHaveBeenCalled();
            });

            it("builds when the build is forced", async () => {
                const [buildName] = await buildService.buildApp("new-deployment", previous, true);

                expect(buildName).toMatch(BUILD_NAME);
                expect(appDeploymentService.waitForBuild).not.toHaveBeenCalled();
                // Recorded before the next Deployment of the same image looks, so that one waits for it.
                expect(queued()).toMatchObject({ name: buildName, fingerprint: previousFingerprint });
            });
        });
    });

    it("stops the builds of older requests of the App before it builds", async () => {
        const builds = vi.spyOn(buildService, "getBuildsForApp").mockResolvedValueOnce([
            { name: "queued", deploymentId: "older-1", status: "PENDING", gitCommit: "a", startTime: new Date() },
            { name: "running", deploymentId: "older-2", status: "RUNNING", gitCommit: "b", startTime: new Date() },
            { name: "done", deploymentId: "older-3", status: "SUCCEEDED", gitCommit: "c", startTime: new Date() },
        ]);
        try {
            await buildService.buildApp(
                "deployment-1",
                createTestApp({ id: "app-1", sourceType: "GIT", buildMethod: "DOCKERFILE" }),
            );

            expect(vi.mocked(buildQueueService.cancel).mock.calls).toEqual([["older-1"], ["older-2"]]);
            expect(enqueue()).toHaveBeenCalled();
        } finally {
            builds.mockRestore();
        }
    });

    it("checks a Dockerfile App's Dockerfile and queues a Dockerfile build", async () => {
        await buildService.buildApp(
            "deployment-1",
            createTestApp({
                id: "app-1",
                sourceType: "GIT",
                buildMethod: "DOCKERFILE",
                gitUrl: "https://github.com/example/repo.git",
                gitBranch: "main",
                dockerfilePath: "./Dockerfile",
            }),
        );

        expect(dockerfileCheckSpy).toHaveBeenCalled();
        expect(queued()).toMatchObject({ name: expect.stringMatching(BUILD_NAME), method: "DOCKERFILE" });
        expect(queued().plan.script).toContain("'--frontend' 'dockerfile.v0'");
    });

    it("plans the clone with the App's source and credential, and the push to the Compute's registry", async () => {
        const app = createTestApp({
            id: "app-1",
            sourceType: "GIT",
            buildMethod: "DOCKERFILE",
            gitUrl: "https://github.com/example/private.git",
            gitBranch: "release",
            gitUsername: "user",
            gitToken: "token",
            dockerfilePath: "./Dockerfile",
        });

        await buildService.buildApp("deployment-1", app);

        const { name, plan } = queued();
        expect(plan).toMatchObject({
            organizationId: app.project.organizationId,
            git: { url: "https://github.com/example/private.git", branch: "release", commit: "abc123" },
            source: { sourceType: "GIT", gitUsername: "user", gitToken: "token" },
        });
        expect(plan.script).toContain(`name=10.192.0.1:5000/app-1:${name}`);
        // The credential travels in the plan, sealed to the Server when it is assigned, never in the script.
        expect(plan.script).not.toContain("token");
    });

    it.each(["AUTOMATIC", "RAILPACK"] as const)(
        "queues %s Apps without checking for a Dockerfile",
        async (buildMethod) => {
            await buildService.buildApp(
                "deployment-1",
                createTestApp({
                    id: "app-1",
                    sourceType: "GIT",
                    buildMethod,
                    gitUrl: "https://github.com/example/repo.git",
                    gitBranch: "main",
                    dockerfilePath: "./Dockerfile",
                }),
            );

            expect(dockerfileCheckSpy).not.toHaveBeenCalled();
            expect(queued()).toMatchObject({ method: buildMethod });
            expect(queued().plan.prepare).toContain("railpack prepare");
        },
    );

    it("plans an SSH clone for GIT_SSH Apps, whose deploy key the queue adds for the Server", async () => {
        await buildService.buildApp(
            "deployment-1",
            createTestApp({
                id: "app-1",
                sourceType: "GIT_SSH",
                buildMethod: "RAILPACK",
                gitUrl: "git@github.com:example/repo.git",
                gitBranch: "main",
            }),
        );

        expect(queued().plan).toMatchObject({
            git: { url: "git@github.com:example/repo.git", branch: "main" },
            source: { sourceType: "GIT_SSH" },
        });
    });

    it("refuses a build pinned to a Server the Compute no longer has", async () => {
        vi.mocked(computeSettingService.getString).mockImplementation(async (_compute, key, fallback) =>
            key === ParamService.BUILD_SERVER ? "gone" : (fallback ?? ""),
        );
        vi.mocked(dataAccess.client.computeNode.findFirst).mockResolvedValueOnce(null);
        try {
            await expect(
                buildService.buildApp("deployment-1", createTestApp({ sourceType: "GIT", buildMethod: "DOCKERFILE" })),
            ).rejects.toThrow("Configured build Server 'gone' is not available.");
            expect(enqueue()).not.toHaveBeenCalled();
        } finally {
            vi.mocked(computeSettingService.getString).mockImplementation(
                async (_compute, _key, fallback) => fallback ?? "",
            );
        }
    });

    it.each(["DOCKERFILE", "RAILPACK", "AUTOMATIC"] as const)(
        "gives a %s build only its build variables, Zeeli Vault values included, by name in its script",
        async (buildMethod) => {
            vi.mocked(zeeliVaultLinkService.valuesForDeployment).mockResolvedValueOnce({
                values: { STRIPE_KEY: "sk_live_vault", API_URL: "https://vault" },
                version: 7,
                projectName: "shop",
                environmentName: "production",
            });
            const app = createTestApp({
                id: "app-1",
                sourceType: "GIT",
                buildMethod,
                gitUrl: "https://github.com/example/repo.git",
                appPorts: [{ port: 3000 }],
                buildVariableNames: ["STRIPE_KEY"],
                variables: { API_URL: "https://app", RAILPACK_PACKAGES: "node@$(VERSION)" },
            } as never);
            // API_URL and the default PORT reach the App only when it runs.
            const delivered = { STRIPE_KEY: "sk_live_vault", RAILPACK_PACKAGES: "node@$(VERSION)" };

            await buildService.buildApp("deployment-1", app);

            expect(zeeliVaultLinkService.valuesForDeployment).toHaveBeenCalledWith("deployment-1", app);
            const { plan } = queued();
            expect(plan.variables).toEqual(delivered);
            expect(plan.script).toContain("'id=STRIPE_KEY,src=/build-variables/STRIPE_KEY'");
            expect(plan.script).not.toMatch(/sk_live_vault|https:\/\/app|node@/);
            // A changed build variable changes the cache the build reads.
            expect(plan.script).toContain(appBuildConfigFingerprint(app, delivered));
            expect(dlog).toHaveBeenCalledWith(
                "deployment-1",
                "The build reads 2 variables: RAILPACK_PACKAGES, STRIPE_KEY. Other variables reach the App only when it runs.",
            );
            expect(JSON.stringify(vi.mocked(dlog).mock.calls)).not.toMatch(/sk_live_vault|https:\/\/app|node@/);
        },
    );

    it("builds nothing when Zeeli Vault cannot deliver the values", async () => {
        vi.mocked(zeeliVaultLinkService.valuesForDeployment).mockRejectedValueOnce(
            new DeploymentFailedException("Zeeli Vault variables could not be read. Vault is unreachable."),
        );

        await expect(
            buildService.buildApp("deployment-1", createTestApp({ sourceType: "GIT", buildMethod: "DOCKERFILE" })),
        ).rejects.toThrow("Zeeli Vault variables could not be read.");
        expect(enqueue()).not.toHaveBeenCalled();
    });

    it("builds nothing when a reference variable is unresolved", async () => {
        const app = createTestApp({
            sourceType: "GIT",
            buildMethod: "DOCKERFILE",
            variables: { API: ["$", "{{", "api.URL", "}}"].join("") },
        });

        await expect(buildService.buildApp("deployment-1", app)).rejects.toThrow(
            "These references name no service or variable in this Environment: api.URL.",
        );
        expect(enqueue()).not.toHaveBeenCalled();
    });

    it("hands no variables to the build of an App without build variables", async () => {
        await buildService.buildApp(
            "deployment-1",
            createTestApp({ sourceType: "GIT", buildMethod: "DOCKERFILE", variables: { DATABASE_URL: "postgres://" } }),
        );

        expect(queued().plan.variables).toEqual({});
        expect(queued().plan.script).not.toContain("'--secret'");
        expect(dlog).toHaveBeenCalledWith(
            "deployment-1",
            "The build reads no variables. Mark a variable Used at build if the build needs it.",
        );
    });
    it("never logs a Dockerfile build's arguments", async () => {
        await buildService.buildApp(
            "deployment-1",
            createTestApp({
                sourceType: "GIT",
                buildMethod: "DOCKERFILE",
                dockerBuildArgs: JSON.stringify({ NPM_TOKEN: "build-arg-secret" }),
            }),
        );

        expect(vi.mocked(dlog).mock.calls.length).toBeGreaterThan(0);
        expect(JSON.stringify(vi.mocked(dlog).mock.calls)).not.toContain("build-arg-secret");
    });
});

describe("BuildService.getBuildsForApp", () => {
    const row = (fields: Record<string, unknown>) => ({
        id: "deployment-1",
        buildJobName: null,
        buildState: null,
        buildMethod: null,
        buildQueuedAt: null,
        buildStartedAt: null,
        buildFinishedAt: null,
        gitCommitHash: null,
        gitCommitMessage: null,
        status: "BUILDING",
        ...fields,
    });

    it("lists a build waiting in the queue or for its Server as PENDING, since it was queued", async () => {
        const queuedAt = new Date("2026-12-01T10:00:00Z");
        vi.mocked(dataAccess.client.appDeployment.findMany).mockResolvedValueOnce([
            row({ id: "queued", buildState: "QUEUED", buildQueuedAt: queuedAt }),
            row({ id: "assigned", buildState: "ASSIGNED", buildQueuedAt: queuedAt }),
        ] as never);

        const builds = await buildService.getBuildsForApp("app-1");

        expect(builds).toEqual([
            expect.objectContaining({ deploymentId: "queued", status: "PENDING", startTime: queuedAt, name: "" }),
            expect.objectContaining({ deploymentId: "assigned", status: "PENDING", startTime: queuedAt }),
        ]);
        expect(dataAccess.client.appDeployment.findMany).toHaveBeenCalledWith(
            expect.objectContaining({ where: { appId: "app-1", buildState: { not: null } } }),
        );
    });

    it("lists a finished build with its job, commit, method and times", async () => {
        const startedAt = new Date("2026-12-01T10:01:00Z");
        const finishedAt = new Date("2026-12-01T10:05:00Z");
        vi.mocked(dataAccess.client.appDeployment.findMany).mockResolvedValueOnce([
            row({
                buildJobName: "build-abc",
                buildState: "SUCCEEDED",
                buildMethod: "DOCKERFILE",
                buildQueuedAt: new Date("2026-12-01T10:00:00Z"),
                buildStartedAt: startedAt,
                buildFinishedAt: finishedAt,
                gitCommitHash: "0123abc",
                gitCommitMessage: "Fix the header",
                status: "DEPLOYED",
            }),
        ] as never);

        expect(await buildService.getBuildsForApp("app-1")).toEqual([
            {
                name: "build-abc",
                startTime: startedAt,
                completionTime: finishedAt,
                status: "SUCCEEDED",
                gitCommit: "0123abc",
                gitCommitMessage: "Fix the header",
                deploymentId: "deployment-1",
                buildMethod: "DOCKERFILE",
                deploymentFailed: false,
            },
        ]);
    });

    it("marks a built image whose Deployment failed after it, and lists a cancelled build as FAILED", async () => {
        vi.mocked(dataAccess.client.appDeployment.findMany).mockResolvedValueOnce([
            row({ id: "pre-deploy", buildState: "SUCCEEDED", status: "ERROR" }),
            row({ id: "cancelled", buildState: "CANCELLED", status: "ERROR" }),
            row({ id: "running", buildState: "RUNNING" }),
        ] as never);

        const builds = await buildService.getBuildsForApp("app-1");

        expect(
            builds.map(({ deploymentId, status, deploymentFailed }) => [deploymentId, status, deploymentFailed]),
        ).toEqual([
            ["pre-deploy", "SUCCEEDED", true],
            ["cancelled", "FAILED", false],
            ["running", "RUNNING", false],
        ]);
    });

    it("lists a build without a known state as UNKNOWN, started at the epoch when it has no times", async () => {
        vi.mocked(dataAccess.client.appDeployment.findMany).mockResolvedValueOnce([
            row({ buildState: "SOMETHING_NEW" }),
        ] as never);

        expect(await buildService.getBuildsForApp("app-1")).toEqual([
            expect.objectContaining({
                status: "UNKNOWN",
                startTime: new Date(0),
                completionTime: undefined,
                gitCommit: "",
                gitCommitMessage: undefined,
                buildMethod: undefined,
            }),
        ]);
    });
});
