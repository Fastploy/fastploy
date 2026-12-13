const mocks = vi.hoisted(() => ({
    findUniqueOrThrow: vi.fn(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
    childUpdate: vi.fn(),
    childFindMany: vi.fn(),
    childUpdateMany: vi.fn(),
    deploymentUpdateMany: vi.fn(),
    buildAndDeploy: vi.fn(),
    record: vi.fn(),
    prepareDatabase: vi.fn(),
    reportStackDeployment: vi.fn(),
    claim: vi.fn(),
}));
vi.mock("@/server/adapters/db.client", () => {
    const client = {
        stackDeployment: {
            findMany: mocks.findMany,
            findUniqueOrThrow: mocks.findUniqueOrThrow,
            findUnique: mocks.findUnique,
            update: mocks.update,
            updateMany: mocks.claim,
        },
        stackDeploymentApp: {
            update: mocks.childUpdate,
            findMany: mocks.childFindMany,
            updateMany: mocks.childUpdateMany,
        },
        appDeployment: { updateMany: mocks.deploymentUpdateMany, findUnique: mocks.record },
        stack: { update: mocks.update },
        $transaction: vi.fn(async (operations: Promise<unknown>[] | ((tx: unknown) => Promise<unknown>)) =>
            typeof operations === "function" ? operations(client) : Promise.all(operations),
        ),
    };
    return { default: { client } };
});
vi.mock("@/server/apps/app.service", () => ({ default: { buildAndDeploy: mocks.buildAndDeploy } }));
vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn(async () => undefined) }));
vi.mock("@/server/stacks/file/file-apply.service", () => ({ default: { prepareDatabase: mocks.prepareDatabase } }));
vi.mock("@/server/connections/github-app.service", () => ({
    default: { commitMessage: vi.fn(async () => "Add the pricing page") },
}));
vi.mock("@/server/connections/github-deployment.service", () => ({
    default: { reportStackDeployment: mocks.reportStackDeployment },
}));

import { CryptoUtils } from "@/server/utils/crypto.utils";
import { tryWithSessionLock } from "@/server/utils/pg-lock.utils";
import { DeploymentRetryingError } from "@/shared/model/service.exception.model";
import { StackDeploymentRunnerService } from "./stack-deployment-runner.service";

describe("Stack deployment recovery", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.record.mockResolvedValue({ status: "APPLIED", errorMessage: null });
        mocks.findUnique.mockResolvedValue({ stackId: "stack", stack: { projectId: "project" } });
        mocks.claim.mockResolvedValue({ count: 1 });
    });
    it("skips completed children and resumes unfinished children with the same deployment identity", async () => {
        mocks.findUniqueOrThrow.mockResolvedValue({
            id: "run",
            status: "DEPLOYING",
            stackId: "stack",
            startedAt: new Date(),
            stack: { id: "stack", environmentId: "environment" },
            release: {
                encryptedSpec: CryptoUtils.encrypt(
                    JSON.stringify({
                        services: [
                            { name: "db", ports: [], dependsOn: [] },
                            { name: "web", ports: [], dependsOn: [] },
                        ],
                    }),
                ),
            },
            apps: [
                {
                    id: "child1",
                    status: "DEPLOYED",
                    appId: "db-app",
                    deploymentId: "completed-id",
                    stackMember: { serviceName: "db" },
                },
                {
                    id: "child2",
                    status: "BUILDING",
                    appId: "web-app",
                    deploymentId: "original-id",
                    stackMember: { serviceName: "web" },
                },
            ],
        });
        await new StackDeploymentRunnerService().run("run", { resume: true });
        expect(mocks.claim).toHaveBeenCalledWith({
            where: { id: "run", status: { in: ["PENDING", "DEPLOYING"] } },
            data: { status: "DEPLOYING", startedAt: expect.any(Date), errorMessage: null },
        });
        expect(mocks.buildAndDeploy).toHaveBeenCalledExactlyOnceWith("web-app", false, "original-id", undefined);
        expect(mocks.childUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ where: { id: "child1" } }));
        expect(mocks.update).toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ status: "DEPLOYED" }) }),
        );
    });
    it("deploys only the services a fastploy.yaml release includes, at its commit", async () => {
        mocks.findUniqueOrThrow.mockResolvedValue({
            id: "run",
            status: "PENDING",
            stackId: "stack",
            startedAt: null,
            stack: {
                id: "stack",
                organizationId: "organization",
                environmentId: "environment",
                configurationMode: "FILE",
                githubAppInstallationId: "installation",
                githubRepositoryId: "42",
                githubRepositoryOwner: "acme",
                githubRepositoryName: "shop",
            },
            release: {
                sourceCommitSha: "abc123",
                encryptedSpec: CryptoUtils.encrypt(
                    JSON.stringify({
                        services: [
                            { name: "db", ports: [{ target: 5432, protocol: "TCP" }], dependsOn: [] },
                            { name: "web", ports: [{ target: 3000, protocol: "TCP" }], dependsOn: ["db"], build: {} },
                        ],
                    }),
                ),
            },
            apps: [
                {
                    id: "child",
                    status: "PENDING",
                    appId: "web-app",
                    deploymentId: "d-web",
                    stackMember: { serviceName: "web" },
                },
            ],
        });

        await new StackDeploymentRunnerService().run("run");

        // The Deployment reads as the commit it builds.
        expect(mocks.buildAndDeploy).toHaveBeenCalledExactlyOnceWith("web-app", false, "d-web", {
            gitCommitHash: "abc123",
            gitCommitMessage: "Add the pricing page",
        });
        // GitHub hears once the run starts deploying, after its status is saved, and once it ends.
        expect(mocks.reportStackDeployment.mock.calls).toEqual([["run"], ["run"]]);
        expect(mocks.update).toHaveBeenCalledBefore(mocks.reportStackDeployment);
        expect(mocks.reportStackDeployment).toHaveBeenCalledBefore(mocks.buildAndDeploy);
        expect(mocks.reportStackDeployment.mock.invocationCallOrder[1]).toBeGreaterThan(
            mocks.update.mock.invocationCallOrder.at(-1) ?? 0,
        );
        expect(mocks.childUpdate).toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ status: "BUILDING" }) }),
        );
    });

    it("creates a fastploy.yaml database's extensions before the services that reference it deploy", async () => {
        const order: string[] = [];
        mocks.buildAndDeploy.mockImplementation(async (appId: string) => order.push(`deploy ${appId}`));
        mocks.prepareDatabase.mockImplementation(async (appId: string) => order.push(`prepare ${appId}`));
        const run = (configurationMode: string) =>
            mocks.findUniqueOrThrow.mockResolvedValue({
                id: "run",
                status: "PENDING",
                stackId: "stack",
                startedAt: null,
                stack: { id: "stack", environmentId: "environment", configurationMode },
                release: {
                    encryptedSpec: CryptoUtils.encrypt(
                        JSON.stringify({
                            services: [
                                { name: "db", ports: [], dependsOn: [], extensions: ["vector"] },
                                { name: "api", ports: [], dependsOn: ["db"] },
                            ],
                        }),
                    ),
                },
                apps: [
                    {
                        id: "c-db",
                        status: "PENDING",
                        appId: "db-app",
                        deploymentId: "d1",
                        stackMember: { serviceName: "db" },
                    },
                    {
                        id: "c-api",
                        status: "PENDING",
                        appId: "api-app",
                        deploymentId: "d2",
                        stackMember: { serviceName: "api" },
                    },
                ],
            });

        run("FILE");
        await new StackDeploymentRunnerService().run("run");
        expect(order).toEqual(["deploy db-app", "prepare db-app", "deploy api-app", "prepare api-app"]);
        expect(mocks.prepareDatabase).toHaveBeenCalledWith("db-app", ["vector"]);
        expect(mocks.prepareDatabase).toHaveBeenCalledWith("api-app", []);

        order.length = 0;
        vi.clearAllMocks();
        mocks.record.mockResolvedValue({ status: "APPLIED", errorMessage: null });
        mocks.findUnique.mockResolvedValue({ stackId: "stack", stack: { projectId: "project" } });
        mocks.childFindMany.mockResolvedValue([]);
        mocks.prepareDatabase.mockRejectedValue(new Error("Fastploy's PostgreSQL has no timescaledb extension."));
        await new StackDeploymentRunnerService().run("run");
        expect(order).toEqual(["deploy db-app"]);
        expect(mocks.childUpdate).toHaveBeenCalledWith({
            where: { id: "c-db" },
            data: expect.objectContaining({
                status: "ERROR",
                errorMessage:
                    "Fastploy's PostgreSQL has no timescaledb extension. Run fastploy logs db --deployment for its log.",
            }),
        });

        vi.clearAllMocks();
        mocks.record.mockResolvedValue({ status: "APPLIED", errorMessage: null });
        mocks.findUnique.mockResolvedValue({ stackId: "stack", stack: { projectId: "project" } });
        run("COMPOSE");
        await new StackDeploymentRunnerService().run("run");
        expect(mocks.prepareDatabase).not.toHaveBeenCalled();
    });

    it("leaves a Stack deployment another process claimed first, and claims only queued ones from a signal", async () => {
        mocks.findUniqueOrThrow.mockResolvedValue({
            id: "run",
            status: "PENDING",
            stackId: "stack",
            stack: { id: "stack", environmentId: "environment" },
            release: { encryptedSpec: CryptoUtils.encrypt(JSON.stringify({ services: [] })) },
            apps: [],
        });
        mocks.claim.mockResolvedValue({ count: 0 });

        await new StackDeploymentRunnerService().run("run");

        expect(mocks.claim).toHaveBeenCalledWith(
            expect.objectContaining({ where: { id: "run", status: { in: ["PENDING"] } } }),
        );
        expect(mocks.update).not.toHaveBeenCalled();
        expect(mocks.buildAndDeploy).not.toHaveBeenCalled();
    });
    it("claims every queued Stack deployment, oldest first, such as after its signal was missed", async () => {
        const runner = new StackDeploymentRunnerService();
        const run = vi.spyOn(runner, "run").mockResolvedValue(undefined);
        mocks.findMany.mockResolvedValue([{ id: "first" }, { id: "second" }]);

        await runner.runQueued();

        expect(mocks.findMany).toHaveBeenCalledWith({
            where: { status: "PENDING" },
            select: { id: true },
            orderBy: { createdAt: "asc" },
        });
        expect(run.mock.calls).toEqual([["first"], ["second"]]);
    });
    it("logs a Stack deployment whose lock it could not take, so a detached run never ends the worker", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        vi.mocked(tryWithSessionLock).mockRejectedValueOnce(new Error("sorry, too many clients already"));

        await expect(new StackDeploymentRunnerService().run("run")).resolves.toBeUndefined();

        expect(error).toHaveBeenCalledWith(
            "[StackDeployment] Stack deployment run did not run; the next reconcile retries it.",
            new Error("sorry, too many clients already"),
        );
        error.mockRestore();
    });
    it("stops at the next layer once its lock is lost, and leaves how it ends to the worker now holding it", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const lost = new AbortController();
        lost.abort(new Error("terminated"));
        vi.mocked(tryWithSessionLock).mockImplementationOnce(async (_key, work) => ({
            held: true,
            value: await work(lost.signal),
        }));
        mocks.findUniqueOrThrow.mockResolvedValue({
            id: "run",
            status: "PENDING",
            stackId: "stack",
            stack: { id: "stack", environmentId: "environment" },
            release: {
                encryptedSpec: CryptoUtils.encrypt(
                    JSON.stringify({ services: [{ name: "web", ports: [], dependsOn: [] }] }),
                ),
            },
            apps: [],
        });

        await new StackDeploymentRunnerService().run("run");

        expect(mocks.buildAndDeploy).not.toHaveBeenCalled();
        expect(mocks.update).not.toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ status: "ERROR" }) }),
        );
        error.mockRestore();
    });
    it("does not replay a terminal Stack deployment", async () => {
        mocks.findUniqueOrThrow.mockResolvedValue({ status: "DEPLOYED" });
        await new StackDeploymentRunnerService().run("done");
        expect(mocks.buildAndDeploy).not.toHaveBeenCalled();
        expect(mocks.update).not.toHaveBeenCalled();
    });
    it("closes members a failure stopped before they started, instead of leaving them queued", async () => {
        const reason = "A Replica stopped with exit code 1 and keeps restarting. Check the App's logs.";
        mocks.record.mockResolvedValue({ status: "ERROR", errorMessage: reason });
        mocks.childFindMany.mockResolvedValue([{ deploymentId: "web-deployment" }]);
        mocks.findUniqueOrThrow.mockResolvedValue({
            id: "run",
            status: "PENDING",
            stackId: "stack",
            stack: { id: "stack", environmentId: "environment", configurationMode: "IMPORTED" },
            release: {
                encryptedSpec: CryptoUtils.encrypt(
                    JSON.stringify({
                        services: [
                            { name: "cache", ports: [], dependsOn: [] },
                            { name: "web", ports: [], dependsOn: ["cache"] },
                        ],
                    }),
                ),
            },
            apps: [
                {
                    id: "cache-child",
                    status: "PENDING",
                    appId: "cache-app",
                    deploymentId: "cache-deployment",
                    stackMember: { serviceName: "cache" },
                },
                {
                    id: "web-child",
                    status: "PENDING",
                    appId: "web-app",
                    deploymentId: "web-deployment",
                    stackMember: { serviceName: "web" },
                },
            ],
        });

        await new StackDeploymentRunnerService().run("run");

        expect(mocks.buildAndDeploy).toHaveBeenCalledExactlyOnceWith("cache-app", false, "cache-deployment", undefined);
        // The member says why; an imported Compose Stack is deployed from the dashboard, not the CLI.
        expect(mocks.childUpdate).toHaveBeenCalledWith({
            where: { id: "cache-child" },
            data: expect.objectContaining({ status: "ERROR", errorMessage: reason }),
        });
        expect(mocks.update).toHaveBeenCalledWith({
            where: { id: "run" },
            data: expect.objectContaining({ status: "ERROR", errorMessage: `cache: ${reason}` }),
        });
        const errorMessage = `Not deployed: cache: ${reason}`;
        expect(mocks.childUpdateMany).toHaveBeenCalledWith({
            where: { stackDeploymentId: "run", status: "PENDING" },
            data: expect.objectContaining({ status: "ERROR", errorMessage }),
        });
        expect(mocks.deploymentUpdateMany).toHaveBeenCalledWith({
            where: { id: { in: ["web-deployment"] }, status: "PENDING" },
            data: { status: "ERROR", errorMessage },
        });
        // The failure reaches GitHub after it is saved.
        expect(mocks.reportStackDeployment).toHaveBeenLastCalledWith("run");
        const [firstSave] = mocks.deploymentUpdateMany.mock.invocationCallOrder;
        assert.isDefined(firstSave);
        expect(mocks.reportStackDeployment.mock.invocationCallOrder.at(-1)).toBeGreaterThan(firstSave);
    });

    describe("waiting for a service of a fastploy.yaml", () => {
        const single = () =>
            mocks.findUniqueOrThrow.mockResolvedValue({
                id: "run",
                status: "PENDING",
                stackId: "stack",
                stack: { id: "stack", environmentId: "environment", configurationMode: "FILE" },
                release: {
                    encryptedSpec: CryptoUtils.encrypt(
                        JSON.stringify({ services: [{ name: "web", ports: [], dependsOn: [] }] }),
                    ),
                },
                apps: [
                    {
                        id: "child",
                        status: "PENDING",
                        appId: "web-app",
                        deploymentId: "d-web",
                        stackMember: { serviceName: "web" },
                    },
                ],
            });
        const memberFailure = () =>
            mocks.childUpdate.mock.calls.map(([call]) => call.data).find((data) => data.status === "ERROR")
                ?.errorMessage;
        beforeEach(() => {
            mocks.childFindMany.mockResolvedValue([]);
            mocks.buildAndDeploy.mockReset().mockResolvedValue(undefined);
            mocks.prepareDatabase.mockReset().mockResolvedValue(undefined);
            single();
        });
        afterEach(() => vi.restoreAllMocks());

        it("waits while it builds and rolls out, until every Replica runs it", async () => {
            mocks.record
                .mockResolvedValueOnce({ status: "BUILDING", errorMessage: null })
                .mockResolvedValueOnce({ status: "DEPLOYING", errorMessage: null })
                .mockResolvedValue({ status: "APPLIED", errorMessage: null });

            await new StackDeploymentRunnerService().run("run");

            expect(mocks.record).toHaveBeenCalledTimes(3);
            expect(mocks.record).toHaveBeenCalledWith({
                where: { id: "d-web" },
                select: { status: true, errorMessage: true, cancelledBy: true },
            });
            expect(mocks.childUpdate).toHaveBeenLastCalledWith({
                where: { id: "child" },
                data: expect.objectContaining({ status: "DEPLOYED" }),
            });
        });

        it("fails a service whose deploy is left to retry at once, instead of waiting on it for days", async () => {
            mocks.buildAndDeploy.mockRejectedValue(
                new DeploymentRetryingError("d-web", new Error("Compute Agent is offline.")),
            );

            await new StackDeploymentRunnerService().run("run");

            expect(mocks.record).not.toHaveBeenCalled();
            expect(memberFailure()).toBe("Compute Agent is offline. Run fastploy logs web --deployment for its log.");
        });

        it("fails with the rollout's reason and the command that shows its log", async () => {
            const reason = "The image ghcr.io/acme/web:1 does not exist. Check its name and tag.";
            mocks.record.mockResolvedValue({ status: "ERROR", errorMessage: reason });

            await new StackDeploymentRunnerService().run("run");

            expect(memberFailure()).toBe(`${reason} Run fastploy logs web --deployment for its log.`);
            expect(mocks.update).toHaveBeenCalledWith({
                where: { id: "run" },
                data: expect.objectContaining({ status: "ERROR", errorMessage: `web: ${reason}` }),
            });
        });

        it("ends the Stack deployment cancelled when someone cancels a service's Deployment", async () => {
            mocks.record.mockResolvedValue({ status: "CANCELLED", errorMessage: null, cancelledBy: "Alex" });
            mocks.childFindMany.mockResolvedValue([{ deploymentId: "d-api" }]);

            await new StackDeploymentRunnerService().run("run");

            // Services the cancel kept from starting are cancelled too, not failed.
            const errorMessage = "Not deployed: web: cancelled by Alex.";
            expect(mocks.childUpdateMany).toHaveBeenCalledWith({
                where: { stackDeploymentId: "run", status: "PENDING" },
                data: expect.objectContaining({ status: "CANCELLED", errorMessage }),
            });
            expect(mocks.deploymentUpdateMany).toHaveBeenCalledWith({
                where: { id: { in: ["d-api"] }, status: "PENDING" },
                data: { status: "CANCELLED", errorMessage },
            });

            expect(mocks.childUpdate).toHaveBeenLastCalledWith({
                where: { id: "child" },
                data: expect.objectContaining({ status: "CANCELLED", errorMessage: "web: cancelled by Alex." }),
            });
            expect(mocks.update).toHaveBeenCalledWith({
                where: { id: "run" },
                data: expect.objectContaining({ status: "CANCELLED", errorMessage: "web: cancelled by Alex." }),
            });
            // The Apps keep what they ran, so the Stack is not in error.
            expect(mocks.update).toHaveBeenCalledWith({
                where: { id: "stack" },
                data: { lifecycleStatus: "RUNNING", lifecycleError: null },
            });

            mocks.record.mockResolvedValue({ status: "CANCELLED", errorMessage: null, cancelledBy: null });
            await new StackDeploymentRunnerService().run("run");
            expect(mocks.childUpdate).toHaveBeenLastCalledWith({
                where: { id: "child" },
                data: expect.objectContaining({ errorMessage: "web: cancelled by someone." }),
            });
        });

        it("says so when a newer deployment of the service replaced it", async () => {
            mocks.record.mockResolvedValue({ status: "SUPERSEDED", errorMessage: null });

            await new StackDeploymentRunnerService().run("run");

            expect(memberFailure()).toBe(
                "A newer deployment of this service replaced this one before it finished. Run fastploy logs web --deployment for its log.",
            );
        });

        it("gives up once a Build and its rollout would have ended, instead of deploying forever", async () => {
            mocks.record.mockResolvedValue({ status: "BUILDING", errorMessage: null });
            vi.spyOn(Date, "now")
                .mockReturnValueOnce(0)
                .mockReturnValue(49 * 60 * 60_000);

            await new StackDeploymentRunnerService().run("run");

            expect(memberFailure()).toBe(
                "The deployment did not finish within 48 hours. Run fastploy logs web --deployment for its log.",
            );
        });
    });
});
