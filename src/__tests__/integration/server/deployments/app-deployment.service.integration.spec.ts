import { CryptoUtils } from "@/server/utils/crypto.utils";
import buildRunnerService from "@/worker/jobs/build-runner.service";

vi.mock("@/server/deployments/deployment.service", () => ({
    default: { createDeployment: vi.fn() },
}));
// A direct image deploys at the digest its tag names when it deploys.
vi.mock("@/server/adapters/container-registry.adapter", async (original) => ({
    ...(await original<typeof import("@/server/adapters/container-registry.adapter")>()),
    default: { digest: vi.fn(async () => "sha256:new") },
}));
// Nothing runs on a Server here.
vi.mock("@/server/signals/rollout.signal", () => ({ rolloutSignal: { publish: vi.fn(async () => undefined) } }));
vi.mock("@/server/deployments/deployment-logs.service", () => ({
    default: {
        setOwnerAppId: vi.fn(),
        catchErrosAndLog: vi.fn(async (_id: string, fn: () => Promise<unknown>) => fn()),
    },
    dlog: vi.fn(),
}));

import { randomUUID } from "node:crypto";
import { createTestApp } from "@/__tests__/app-test.utils";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import appService from "@/server/apps/app.service";
import { AppDeploymentService } from "@/server/deployments/app-deployment.service";
import deploymentService from "@/server/deployments/deployment.service";
import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import { DeploymentRetryingError } from "@/shared/model/service.exception.model";

const digest = `sha256:${"d".repeat(64)}`;

describe("durable App deployment ordering", () => {
    const ctx = createPrismaTestContext("app-deployment");
    let app: AppExecutionModel;
    let service: AppDeploymentService;
    beforeEach(async () => {
        vi.clearAllMocks();
        service = new AppDeploymentService();
        const { organization, compute } = await createTestOrganizationAndCompute("deploy");
        const { project, environment } = await createTestProjectAndEnvironment("deploy", organization.id, compute.id);
        const row = await ctx.getDataAccess().client.app.create({
            data: {
                name: "test",
                projectId: project.id,
                environmentId: environment.id,
                sourceType: "CONTAINER",
            },
        });
        app = createTestApp({
            ...row,
            project,
            environment: { ...environment, compute },
            containerImageSource: "image:a",
        });
    });
    const origin = { trigger: "deploy", triggeredBy: "Alex" } as const;
    const reserve = (id: string) => service.reserve(app.id, id, true, origin, async () => app);

    it("keeps a request cancelled during its run cancelled, and ends a racing rollout and cancellation one way", async () => {
        const record = (id: string) => ctx.getDataAccess().client.appDeployment.findUniqueOrThrow({ where: { id } });
        const id = randomUUID();
        await reserve(id);
        const applying = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const run = service.run(app.id, id, async () => {
            applying.resolve();
            await release.promise;
            return "DEPLOYING";
        });
        await applying.promise;
        expect(await service.markCancelled(app.id, id, "Ana", ["PENDING", "BUILDING"])).toBe(true);
        release.resolve();
        await run;
        expect(await record(id)).toMatchObject({
            status: "CANCELLED",
            cancelledBy: "Ana",
            trigger: "deploy",
            triggeredBy: "Alex",
        });
        expect(await service.finishRollout(app.id, id)).toBe(false);

        const other = randomUUID();
        await reserve(other);
        await service.run(app.id, other, async () => "DEPLOYING");
        const [finished, cancelled] = await Promise.all([
            service.finishRollout(app.id, other),
            service.markCancelled(app.id, other, "Ana", ["DEPLOYING"]),
        ]);
        expect(finished).not.toBe(cancelled);
        expect((await record(other)).status).toBe(finished ? "APPLIED" : "CANCELLED");
    });

    it("serializes stop/delete after apply and prevents a pending build from resuming afterwards", async () => {
        const id = randomUUID();
        await reserve(id);
        const applying = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const events: string[] = [];
        const run = service.run(app.id, id, async () => {
            applying.resolve();
            await release.promise;
            events.push("apply");
            return "BUILDING";
        });
        await applying.promise;
        const cancel = service.cancelPending(app.id, async () => {
            events.push("stop");
        });
        release.resolve();
        await Promise.all([run, cancel]);
        service = new AppDeploymentService();
        await service.run(app.id, id, async () => {
            events.push("late-build");
            return "DEPLOYING";
        });
        expect(events).toEqual(["apply", "stop"]);
        expect(await service.getPendingForCompute(app.environment.computeId)).toEqual([]);
        const newer = randomUUID();
        await reserve(newer);
        await service.run(app.id, newer, async () => {
            events.push("new-deploy");
            return "DEPLOYING";
        });
        expect(events).toEqual(["apply", "stop", "new-deploy"]);
    });

    it("ignores historical builds on restart and late completion after a newer direct image deploy", async () => {
        const older = randomUUID();
        await reserve(older);
        await service.run(app.id, older, async () => "BUILDING");
        const newer = randomUUID();
        app.containerImageSource = "image:b";
        await reserve(newer);
        const applied: string[] = [];
        await service.run(app.id, newer, async (snapshot) => {
            applied.push(snapshot.containerImageSource ?? "");
            return "DEPLOYING";
        });
        service = new AppDeploymentService();
        await service.run(app.id, older, async () => {
            applied.push("old-build");
            return "DEPLOYING";
        });
        await service.run(app.id, newer, async () => {
            applied.push("duplicate");
            return "DEPLOYING";
        });
        expect(applied).toEqual(["image:b"]);
        expect(
            (await ctx.getDataAccess().client.appDeployment.findUniqueOrThrow({ where: { id: older } })).status,
        ).toBe("SUPERSEDED");
    });

    it("rejects out-of-order build completion even before the desired build finishes", async () => {
        const older = randomUUID();
        const newer = randomUUID();
        await reserve(older);
        await reserve(newer);
        const applied = vi.fn(async () => "DEPLOYING" as const);
        await service.run(app.id, older, applied);
        expect(applied).not.toHaveBeenCalled();
        await service.run(app.id, newer, applied);
        expect(applied).toHaveBeenCalledTimes(1);
    });

    it("supersedes a rollout under way as soon as a newer deploy is requested, and ends each one once", async () => {
        const status = async (id: string) =>
            (await ctx.getDataAccess().client.appDeployment.findUniqueOrThrow({ where: { id } })).status;
        const first = randomUUID();
        await reserve(first);
        await service.run(app.id, first, async () => "DEPLOYING");
        expect(await status(first)).toBe("DEPLOYING");

        const second = randomUUID();
        await reserve(second);
        // The first says so at once, instead of reading as deploying until the second is live.
        expect(await status(first)).toBe("SUPERSEDED");
        expect(await service.finishRollout(app.id, first, "A Replica stopped with exit code 1.")).toBe(false);
        expect(await status(first)).toBe("SUPERSEDED");

        await service.run(app.id, second, async () => "DEPLOYING");
        expect(await service.finishRollout(app.id, second)).toBe(true);
        expect(await status(second)).toBe("APPLIED");
        expect(await service.finishRollout(app.id, second, "late")).toBe(false);
        expect(await status(second)).toBe("APPLIED");

        // Stopping the App ends a rollout under way too.
        const third = randomUUID();
        await reserve(third);
        await service.run(app.id, third, async () => "DEPLOYING");
        await service.cancelPending(app.id, async () => undefined);
        expect(await status(third)).toBe("SUPERSEDED");
    });

    it("opens a rollout again for a restart, so it records how the restart ends, and leaves an open one alone", async () => {
        const record = (id: string) => ctx.getDataAccess().client.appDeployment.findUniqueOrThrow({ where: { id } });
        const failed = randomUUID();
        await reserve(failed);
        await service.run(app.id, failed, async () => "DEPLOYING");
        await service.finishRollout(app.id, failed, "A Replica stopped with exit code 1.");

        await service.reopenRollout(app.id, failed);
        expect(await record(failed)).toMatchObject({ status: "DEPLOYING", errorMessage: null });
        expect(await service.finishRollout(app.id, failed)).toBe(true);
        expect((await record(failed)).status).toBe("APPLIED");

        // A Deployment that runs rolls out again too, and says how the restart ended.
        await service.reopenRollout(app.id, failed);
        expect((await record(failed)).status).toBe("DEPLOYING");
        await service.markCancelled(app.id, failed, "Ada", ["DEPLOYING"]);
        await service.reopenRollout(app.id, failed);
        expect((await record(failed)).status).toBe("CANCELLED");
    });

    it("preserves encrypted input and dates across edits, repeat requests and interrupted apply", async () => {
        const id = randomUUID();
        app.variables = { TOKEN: "original-secret", PEM: "line one\nline two" };
        const original = await reserve(id);
        expect(original.encryptedApp).not.toContain("original-secret");
        app.variables = { TOKEN: "changed" };
        app.containerImageSource = "image:changed";
        const repeated = await reserve(id);
        expect(repeated.sequence).toBe(original.sequence);
        await expect(
            service.run(app.id, id, async () => {
                throw new Error("connection interrupted");
            }),
        ).rejects.toBeInstanceOf(DeploymentRetryingError);
        service = new AppDeploymentService();
        await service.run(app.id, id, async (snapshot) => {
            expect(snapshot.variables).toEqual({ TOKEN: "original-secret", PEM: "line one\nline two" });
            expect(snapshot.containerImageSource).toBe("image:a");
            expect(snapshot.createdAt).toBeInstanceOf(Date);
            return "DEPLOYING";
        });
    });

    it("refuses to run a Deployment again whose settings are no longer kept", async () => {
        const db = ctx.getDataAccess().client;
        const id = randomUUID();
        await reserve(id);
        await db.appDeployment.update({ where: { id }, data: { encryptedApp: null, status: "SUPERSEDED" } });
        await expect(
            db.$transaction((tx) =>
                service.reserveRetryInTransaction(tx, app.id, id, randomUUID(), {
                    trigger: "rollback",
                    triggeredBy: "Ana",
                }),
            ),
        ).rejects.toThrow("That Deployment is too old to run again: its settings are no longer kept.");
    });

    it("names the commit the running Deployment was built from with that Deployment's branch and its GitHub page", async () => {
        const db = ctx.getDataAccess().client;
        const built = { ...app, sourceType: "GITHUB", gitBranch: "feature/search" };
        Object.assign(built, { githubRepositoryOwner: "acme", githubRepositoryName: "web" });
        const sha = "a".repeat(40);
        const [running, building] = [randomUUID(), randomUUID()];
        await service.reserve(app.id, running, false, origin, async () => built);
        await db.appDeployment.update({ where: { id: running }, data: { status: "APPLIED", gitCommitHash: sha } });
        // A newer request on another branch builds main's head but runs nothing yet.
        await service.reserve(app.id, building, false, origin, async () => ({ ...built, gitBranch: "main" }));
        await db.appDeployment.update({ where: { id: building }, data: { gitCommitHash: "b".repeat(40) } });

        expect(await service.getRunningCommit(app.id)).toEqual({
            hash: sha,
            branch: "feature/search",
            url: `https://github.com/acme/web/commit/${sha}`,
        });
        expect(await service.getRunningCommit(randomUUID())).toBeUndefined();
    });

    it("serializes a new reservation behind an in-flight apply", async () => {
        const oldId = randomUUID();
        const newId = randomUUID();
        await reserve(oldId);
        const entered = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        const order: string[] = [];
        const applying = service.run(app.id, oldId, async () => {
            entered.resolve();
            await finish.promise;
            order.push("old applied");
            return "DEPLOYING";
        });
        await entered.promise;
        const reserving = reserve(newId).then(() => order.push("new reserved"));
        finish.resolve();
        await Promise.all([applying, reserving]);
        expect(order).toEqual(["old applied", "new reserved"]);
    });

    it("records the image and fingerprint of the build a Deployment runs, which a rollback keeps and a retry builds again", async () => {
        const record = (id: string) => ctx.getDataAccess().client.appDeployment.findUniqueOrThrow({ where: { id } });
        const built = randomUUID();
        await reserve(built);
        const ran = { buildJobName: "build-a", buildDigest: digest, buildFingerprint: "fingerprint-a" };
        await service.recordBuild(built, { tag: "build-a", digest }, "fingerprint-a");
        expect(await record(built)).toMatchObject(ran);
        // A Deployment that already recorded its build keeps the fingerprint when it records the build again.
        await service.recordBuild(built, { tag: "build-a", digest });
        expect((await record(built)).buildFingerprint).toBe("fingerprint-a");

        const client = ctx.getDataAccess().client;
        const rollback = randomUUID();
        const retry = randomUUID();
        await client.$transaction((tx) =>
            service.reserveRetryInTransaction(tx, app.id, built, rollback, { trigger: "rollback", triggeredBy: null }),
        );
        await client.$transaction((tx) =>
            service.reserveRetryInTransaction(tx, app.id, built, retry, { trigger: "redeploy", triggeredBy: null }),
        );
        expect(await record(rollback)).toMatchObject(ran);
        expect(await record(retry)).toMatchObject({ buildJobName: null, buildDigest: null, buildFingerprint: null });
        // Naming the earlier build is not reusing it: only the decision to run its image marks the rollback.
        expect((await record(rollback)).imageReusedAt).toBeNull();
        await service.recordBuild(rollback, { tag: "build-a", digest }, undefined, true);
        expect((await record(rollback)).imageReusedAt).toBeInstanceOf(Date);
        await service.recordBuild(rollback, { tag: "build-b", digest });
        expect((await record(rollback)).imageReusedAt).toBeNull();
        expect((await record(built)).imageReusedAt).toBeNull();

        // A run again that waits for another build, or finds the image gone, leaves no earlier run's mark.
        await service.recordBuild(rollback, { tag: "build-a", digest }, undefined, true);
        await service.forgetImageReuse(rollback);
        expect((await record(rollback)).imageReusedAt).toBeNull();
        await service.recordBuild(rollback, { tag: "build-a", digest }, undefined, true);
        await service.waitForBuild(rollback, built);
        expect(await record(rollback)).toMatchObject({
            imageReusedAt: null,
            buildJobName: null,
            buildWaitsForId: built,
        });
    });

    it("names the commit of a Deployment reserved at it, as fastploy.yaml's are, and never pins another", async () => {
        const id = randomUUID();
        app.sourceType = "GIT";
        await reserve(id);
        const pinned = () => ctx.getDataAccess().client.appDeployment.findUniqueOrThrow({ where: { id } });
        await ctx.getDataAccess().client.appDeployment.update({ where: { id }, data: { gitCommitHash: "commit-a" } });

        await service.pinRevision(id, "commit-b", "another");
        expect(await pinned()).toMatchObject({ gitCommitHash: "commit-a", gitCommitMessage: null });
        await service.pinRevision(id, "commit-a", "Add the cart");
        await service.pinRevision(id, "commit-a", "Reworded");
        expect(await pinned()).toMatchObject({ gitCommitHash: "commit-a", gitCommitMessage: "Add the cart" });
    });

    it("applies build completions from immutable input and fences them after direct image deployment", async () => {
        const buildId = randomUUID();
        app.sourceType = "GIT";
        app.variables = { CONFIG: "original" };
        await reserve(buildId);
        await service.pinRevision(buildId, "commit-a", "original");
        await service.recordBuild(buildId, { tag: "build-a", digest });
        app.variables = { CONFIG: "edited" };
        await appService.completeBuild(app.id, buildId, "wrong-job", "commit-a");
        expect(deploymentService.createDeployment).not.toHaveBeenCalled();
        await appService.completeBuild(app.id, buildId, "build-a", "commit-a");
        expect(deploymentService.createDeployment).toHaveBeenCalledWith(
            buildId,
            expect.objectContaining({ variables: { CONFIG: "original" } }),
            digest,
        );
        const directId = randomUUID();
        app.sourceType = "CONTAINER";
        app.containerImageSource = "image:new";
        await reserve(directId);
        await appService.buildAndDeploy(app.id, false, directId);
        expect(deploymentService.createDeployment).toHaveBeenLastCalledWith(
            directId,
            expect.objectContaining({ containerImageSource: "image:new@sha256:new" }),
        );
        await appService.completeBuild(app.id, buildId, "build-a", "commit-a");
        expect(deploymentService.createDeployment).toHaveBeenCalledTimes(2);
        // The build's end reaches its Deployment again, as the worker's sweep would hand it over.
        await ctx.getDataAccess().client.appDeployment.update({
            where: { id: buildId },
            data: { buildState: "SUCCEEDED", buildFinishedAt: new Date(0), buildLogDoneAt: new Date(0) },
        });
        await buildRunnerService.handleEnded();
        expect(deploymentService.createDeployment).toHaveBeenCalledTimes(2);
    });

    it("late-binds referenced credentials while retaining the original repository destination", async () => {
        const client = ctx.getDataAccess().client;
        const connection = await client.gitConnection.create({
            data: {
                organizationId: app.project.organizationId,
                name: "git",
                provider: "GIT",
                host: "github.com",
                username: "git-user",
                encryptedToken: CryptoUtils.encrypt("first-token"),
            },
        });
        await client.app.update({
            where: { id: app.id },
            data: {
                sourceType: "GIT",
                gitUrl: "https://github.com/acme/original.git",
                gitConnectionId: connection.id,
            },
        });
        const id = randomUUID();
        await service.reserve(app.id, id, true, origin, (tx) => appService.getExtendedForSnapshot(app.id, tx));
        await client.app.update({ where: { id: app.id }, data: { gitUrl: "https://github.com/acme/edited.git" } });
        for (const token of ["rotated-token", "new-token"]) {
            await client.gitConnection.update({
                where: { id: connection.id },
                data: { encryptedToken: CryptoUtils.encrypt(token) },
            });
            await service.run(app.id, id, async (snapshot) => {
                expect(snapshot.gitToken).toBeNull();
                expect(snapshot.gitUrl).toBe("https://github.com/acme/original.git");
                const resolved = await appService.resolveConnectionCredentials(snapshot);
                expect(resolved.gitToken).toBe(token);
                return "BUILDING";
            });
        }
        await client.app.update({ where: { id: app.id }, data: { gitConnectionId: null } });
        await client.gitConnection.delete({ where: { id: connection.id } });
        await expect(
            service.run(app.id, id, async (snapshot) => {
                await appService.resolveConnectionCredentials(snapshot);
                return "BUILDING";
            }),
        ).rejects.toBeInstanceOf(DeploymentRetryingError);
        // The connection may come back, so the request stays open to be tried again with why it waits.
        expect(await client.appDeployment.findUniqueOrThrow({ where: { id } })).toMatchObject({
            status: "BUILDING",
            failingSince: expect.any(Date),
            errorMessage: expect.any(String),
        });
    });

    it("refuses reusing another App's deployment identity", async () => {
        const id = randomUUID();
        await reserve(id);
        await expect(service.reserve("other-app", id, false, origin, async () => app)).rejects.toThrow(
            "Deployment belongs to another App.",
        );
    });
    async function createActiveRestore(targetAppId = app.id, targetVolumeId?: string) {
        const client = ctx.getDataAccess().client;
        const storage = await client.objectStorageConnection.create({
            data: {
                organizationId: app.project.organizationId,
                name: randomUUID(),
                bucketName: "restore-test",
                endpoint: "https://storage.invalid",
                region: "test",
                encryptedAccessKeyId: "fixture",
                encryptedSecretKey: "fixture",
            },
        });
        const policy = await client.backupPolicy.create({
            data: {
                organizationId: app.project.organizationId,
                computeId: app.environment.computeId,
                appId: app.id,
                environmentId: app.environmentId,
                storageConnectionId: storage.id,
                name: "restore fence",
                kind: "DATABASE_LOGICAL",
                schedule: "0 0 * * *",
                encryptedRecoveryKey: "fixture",
            },
        });
        const run = await client.backupRun.create({
            data: {
                organizationId: app.project.organizationId,
                computeId: app.environment.computeId,
                policyId: policy.id,
            },
        });
        const artifact = await client.backupArtifact.create({ data: { runId: run.id, kind: "DATABASE_LOGICAL" } });
        return client.restoreRun.create({
            data: {
                organizationId: app.project.organizationId,
                computeId: app.environment.computeId,
                artifactId: artifact.id,
                targetAppId,
                targetVolumeId,
                targetEnvironmentId: app.environmentId,
                activeTargetKey: `app:${targetAppId}`,
                status: "FAILED",
            },
        });
    }

    it("blocks deployment and config/deletion while a Restore retains ownership, including failed recoverable restores", async () => {
        const id = randomUUID();
        await reserve(id);
        const restore = await createActiveRestore();
        const apply = vi.fn(async () => "DEPLOYING" as const);
        await expect(reserve(randomUUID())).rejects.toThrow("active Restore");
        await expect(service.run(app.id, id, apply)).rejects.toThrow("active Restore");
        await expect(service.cancelPending(app.id, async () => undefined)).rejects.toThrow("active Restore");
        await expect(appService.save({ id: app.id, name: "changed" })).rejects.toThrow("active Restore");
        await expect(appService.saveVolume({ appId: app.id, containerMountPath: "/new", size: 1 })).rejects.toThrow(
            "active Restore",
        );
        await expect(appService.deleteById(app.id)).rejects.toThrow("active Restore");
        expect(apply).not.toHaveBeenCalled();
        expect(await ctx.getDataAccess().client.app.findUnique({ where: { id: app.id } })).toMatchObject({
            name: "test",
        });
        await ctx
            .getDataAccess()
            .client.restoreRun.update({ where: { id: restore.id }, data: { activeTargetKey: null } });
        await service.run(app.id, id, apply);
        expect(apply).toHaveBeenCalledOnce();
    });

    it("serializes Restore admission after an in-flight apply and blocks a queued mutation", async () => {
        const id = randomUUID();
        await reserve(id);
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const events: string[] = [];
        const running = service.run(app.id, id, async () => {
            entered.resolve();
            await release.promise;
            events.push("applied");
            return "DEPLOYING";
        });
        await entered.promise;
        const admission = service.withAppLock(app.id, async () => {
            await createActiveRestore();
            events.push("restore-admitted");
        });
        const mutation = appService.save({ id: app.id, name: "must-not-save" });
        const rejected = expect(mutation).rejects.toThrow("active Restore");
        release.resolve();
        await Promise.all([running, admission, rejected]);
        expect(events).toEqual(["applied", "restore-admitted"]);
    });

    it("fences existing shared consumers and prevents attaching a new consumer during owner Restore", async () => {
        const client = ctx.getDataAccess().client;
        const ownerVolume = await client.appVolume.create({
            data: { appId: app.id, containerMountPath: "/data", size: 1 },
        });
        const consumer = await client.app.create({
            data: { name: "consumer", projectId: app.projectId, environmentId: app.environmentId },
        });
        const restore = await createActiveRestore(app.id, ownerVolume.id);
        await expect(
            appService.saveVolume({
                appId: consumer.id,
                sharedVolumeId: ownerVolume.id,
                containerMountPath: "/shared",
                size: 1,
            }),
        ).rejects.toThrow("active Restore");
        expect(await client.appVolume.count({ where: { appId: consumer.id } })).toBe(0);
        await client.appVolume.create({
            data: { appId: consumer.id, sharedVolumeId: ownerVolume.id, containerMountPath: "/shared", size: 1 },
        });
        await expect(service.withMutableApp(consumer.id, async () => undefined)).rejects.toThrow("active Restore");
        await client.restoreRun.update({ where: { id: restore.id }, data: { activeTargetKey: null } });
        await expect(appService.deleteVolumeById(ownerVolume.id)).rejects.toThrow("Detach shared Volume consumers");
        expect(await client.appVolume.count({ where: { id: ownerVolume.id } })).toBe(1);
    });
    it("retains transaction fencing through commit without deadlocking later writes in that transaction", async () => {
        const firstWrite = Promise.withResolvers<void>();
        const admissionEntered = Promise.withResolvers<void>();
        const events: string[] = [];
        const client = ctx.getDataAccess().client;
        const config = client.$transaction(async (tx) => {
            await appService.save({ id: app.id, name: "first" }, true, tx);
            firstWrite.resolve();
            await admissionEntered.promise;
            await appService.save({ id: app.id, name: "second" }, true, tx);
            events.push("config-finished");
        });
        await firstWrite.promise;
        const admission = service.withAppLock(app.id, () =>
            client.$transaction(async (tx) => {
                admissionEntered.resolve();
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${app.id}, 0))`;
                const stored = await tx.app.findUniqueOrThrow({ where: { id: app.id } });
                expect(stored.name).toBe("second");
                events.push("restore-admission");
            }),
        );
        await Promise.all([config, admission]);
        expect(events).toEqual(["config-finished", "restore-admission"]);
    });
});
