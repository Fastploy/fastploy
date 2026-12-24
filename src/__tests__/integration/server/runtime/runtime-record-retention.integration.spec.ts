import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { createTestApp } from "@/__tests__/app-test.utils";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import { pruneRuntimeRecords } from "@/server/runtime/runtime-record-retention.utils";
import { appRuntimeSpec } from "@/server/runtime/runtime-spec.utils";
import workloadDesiredService from "@/server/runtime/workload-desired.service";

const HOUR_MS = 60 * 60 * 1000;
const WEEK_AGO = new Date(Date.now() - 7 * 24 * HOUR_MS);
const YESTERDAY = new Date(Date.now() - 24 * HOUR_MS);
const LAST_YEAR = new Date(Date.now() - 365 * 24 * HOUR_MS);

const SEALED = new Uint8Array([1, 2, 3]);

type Seeded = { appId: string; environmentId: string; serverId: string };

/**
 * The settings, bundles and runtime specs the daily maintenance deletes. Every Deployment is one whose settings were cleared, on
 * an App that serves a later one, so each case shows what alone keeps it.
 */
describe("the retention of Deployments' settings, sealed bundles and runtime specs", () => {
    const ctx = createPrismaTestContext("runtime-record-retention");
    const db = () => ctx.getDataAccess().client;

    async function seed(): Promise<Seeded> {
        const { organization, compute } = await createTestOrganizationAndCompute("runtime-retention");
        const { project, environment } = await createTestProjectAndEnvironment(
            "runtime-retention",
            organization.id,
            compute.id,
        );
        const app = await db().app.create({
            data: { name: "web", projectId: project.id, environmentId: environment.id },
        });
        const server = await db().computeNode.create({
            data: {
                computeId: compute.id,
                name: "one",
                identityPublicKey: "ed25519:one",
                sealingPublicKey: "age1one",
            },
        });
        const seeded = { appId: app.id, environmentId: environment.id, serverId: server.id };
        const serving = await deploy(seeded, { status: "APPLIED" });
        await rollout(seeded, serving, { startedAt: YESTERDAY, acceptedAt: YESTERDAY, endedAt: YESTERDAY });
        return seeded;
    }

    /** One with a spec of its own, sealed to the Server, by default a replaced one whose settings were cleared. */
    async function deploy(
        { appId, serverId }: Seeded,
        data: Partial<Prisma.AppDeploymentCreateInput> = {},
    ): Promise<string> {
        const id = randomUUID();
        await db().appDeployment.create({
            data: {
                id,
                app: { connect: { id: appId } },
                status: "SUPERSEDED",
                forceBuild: false,
                trigger: "deploy",
                sealedArtifacts: { create: { hash: `artifact-${id}`, serverId, sealed: SEALED } },
                runtimeSpec: { create: { specHash: `spec-${id}`, encryptedSpec: "encrypted", keptAt: WEEK_AGO } },
                updatedAt: WEEK_AGO,
                ...data,
            },
        });
        return id;
    }

    const rollout = ({ appId }: Seeded, deploymentId: string, times: Partial<Prisma.RolloutUncheckedCreateInput>) =>
        db().rollout.create({
            data: {
                appId,
                deploymentId,
                strategy: "ROLLING",
                replicas: 1,
                drainSeconds: 0,
                minReadySeconds: 0,
                progressDeadlineSeconds: 60,
                ...times,
            },
        });

    const task = ({ appId, environmentId, serverId }: Seeded, finishedAt: Date | null) =>
        db().task.create({
            data: {
                id: `t${randomUUID().slice(0, 12)}`,
                appId,
                environmentId,
                serverId,
                source: `run-${randomUUID()}`,
                payload: {},
                timeoutSeconds: 60,
                finishedAt,
            },
        });

    const isKept = async (deploymentId: string) => {
        const [artifacts, specs] = await Promise.all([
            db().sealedArtifact.count({ where: { deploymentId } }),
            db().runtimeSpec.count({ where: { specHash: `spec-${deploymentId}` } }),
        ]);
        expect(artifacts).toBe(specs);
        return artifacts === 1;
    };

    const keepsSettings = async (id: string) =>
        (await db().appDeployment.findUniqueOrThrow({ where: { id } })).encryptedApp !== null;

    const fail = async (seeded: Seeded, count: number) => {
        for (let failed = 0; failed < count; failed += 1)
            await deploy(seeded, { status: "ERROR", encryptedApp: "encrypted" });
    };

    const settingsKept = () => db().appDeployment.count({ where: { encryptedApp: { not: null } } });

    it("deletes what a Deployment that can never run again left, and nothing of the one that serves", async () => {
        const seeded = await seed();
        const [failed, replaced] = [await deploy(seeded, { status: "ERROR" }), await deploy(seeded)];
        await rollout(seeded, replaced, { startedAt: WEEK_AGO, acceptedAt: WEEK_AGO, endedAt: WEEK_AGO });
        await task(seeded, WEEK_AGO);

        await expect(pruneRuntimeRecords()).resolves.toEqual({ snapshots: 0, artifacts: 2, specs: 2 });

        expect(await isKept(failed)).toBe(false);
        expect(await isKept(replaced)).toBe(false);
        expect(await db().sealedArtifact.count()).toBe(1);
        expect(await db().appDeployment.findUniqueOrThrow({ where: { id: replaced } })).toMatchObject({
            status: "SUPERSEDED",
            runtimeSpecHash: null,
        });
        await expect(pruneRuntimeRecords()).resolves.toEqual({ snapshots: 0, artifacts: 0, specs: 0 });
    });

    it("deletes those of a Deployment that ran until a later one replaced it, past those Roll back lists", async () => {
        const seeded = await seed();
        // Made before the later ones, still with its settings: it stays APPLIED, as every Deployment that went live.
        const replaced = await deploy(seeded, { status: "APPLIED", encryptedApp: "encrypted" });
        const later = [];
        for (let count = 0; count < 19; count += 1)
            later.push(await deploy(seeded, { status: "APPLIED", encryptedApp: "encrypted" }));
        await expect(pruneRuntimeRecords()).resolves.toEqual({ snapshots: 0, artifacts: 0, specs: 0 });
        expect(await isKept(replaced)).toBe(true);

        // The twentieth after it: Roll back lists it no more.
        await deploy(seeded, { status: "ERROR", encryptedApp: "encrypted" });
        await expect(pruneRuntimeRecords()).resolves.toEqual({ snapshots: 1, artifacts: 1, specs: 1 });
        expect(await isKept(replaced)).toBe(false);
        expect(await settingsKept()).toBe(20);
        for (const deployment of later) expect(await isKept(deployment)).toBe(true);
    });

    it("keeps those of the newest Deployment that went live, however many failed after it", async () => {
        const seeded = await seed();
        const live = await deploy(seeded, { status: "APPLIED", encryptedApp: "encrypted" });
        for (let count = 0; count < 21; count += 1)
            await deploy(seeded, { status: "ERROR", encryptedApp: "encrypted" });
        await expect(pruneRuntimeRecords()).resolves.toMatchObject({ snapshots: 1 });
        expect(await isKept(live)).toBe(true);
        expect(await keepsSettings(live)).toBe(true);
    });

    it("keeps the settings of the Deployment that was live before, which Cancel goes back to", async () => {
        const seeded = await seed();
        const [older, before, live] = [
            await deploy(seeded, { status: "APPLIED", encryptedApp: "encrypted" }),
            await deploy(seeded, { status: "APPLIED", encryptedApp: "encrypted" }),
            await deploy(seeded, { status: "APPLIED", encryptedApp: "encrypted" }),
        ];
        await fail(seeded, 20);
        await expect(pruneRuntimeRecords()).resolves.toMatchObject({ snapshots: 1 });
        expect(await keepsSettings(older)).toBe(false);
        expect(await keepsSettings(before)).toBe(true);
        expect(await keepsSettings(live)).toBe(true);
    });

    it("keeps the settings of a Deployment something still runs, however many failed after it", async () => {
        const seeded = await seed();
        const { appId, environmentId, serverId } = seeded;
        const kept = (data: Partial<Prisma.AppDeploymentCreateInput> = {}) =>
            deploy(seeded, { encryptedApp: "encrypted", ...data });
        const open = [await kept({ status: "PENDING" }), await kept({ status: "DEPLOYING" })];
        const [replicated, serving, unused] = [await kept(), await kept({ status: "ERROR" }), await kept()];
        await db().replica.create({
            data: {
                id: "r0123456789ab",
                appId,
                environmentId,
                serverId,
                deploymentId: replicated,
                desiredState: "RUN",
            },
        });
        await rollout(seeded, serving, { startedAt: new Date(), acceptedAt: new Date(), endedAt: new Date() });
        await fail(seeded, 20);
        await expect(pruneRuntimeRecords()).resolves.toMatchObject({ snapshots: 1 });
        expect(await keepsSettings(unused)).toBe(false);
        for (const id of [...open, replicated, serving]) expect(await keepsSettings(id)).toBe(true);
    });

    it.each<[string, Partial<Prisma.AppDeploymentCreateInput>]>([
        ["a person can roll back to", { encryptedApp: "encrypted" }],
        ["is waiting", { status: "PENDING" }],
        ["is building", { status: "BUILDING" }],
        ["is rolling out", { status: "DEPLOYING" }],
        ["is applied", { status: "APPLIED" }],
        ["changed within the last day", { updatedAt: new Date(Date.now() - 23 * HOUR_MS) }],
    ])("keeps those of a Deployment that %s", async (_case, data) => {
        const deployment = await deploy(await seed(), data);
        await expect(pruneRuntimeRecords()).resolves.toEqual({ snapshots: 0, artifacts: 0, specs: 0 });
        expect(await isKept(deployment)).toBe(true);
    });

    it.each(["RUN", "DRAIN", "STOP"])("keeps those a Replica to %s names", async (desiredState) => {
        const seeded = await seed();
        const deployment = await deploy(seeded);
        const { appId, environmentId, serverId } = seeded;
        await db().replica.create({
            data: { id: "r0123456789ab", appId, environmentId, serverId, deploymentId: deployment, desiredState },
        });
        await expect(pruneRuntimeRecords()).resolves.toEqual({ snapshots: 0, artifacts: 0, specs: 0 });
        expect(await isKept(deployment)).toBe(true);
    });

    it.each([
        ["an open rollout places", { startedAt: LAST_YEAR }],
        // An App's Cron jobs, commands, restores and next start use it, however old it is.
        ["the App's last accepted rollout runs", { startedAt: LAST_YEAR, acceptedAt: new Date(), endedAt: new Date() }],
        [
            "the App's last rollout to start and be accepted runs",
            { startedAt: new Date(), acceptedAt: LAST_YEAR, endedAt: LAST_YEAR },
        ],
    ])("keeps those of a Deployment %s", async (_case, times) => {
        const seeded = await seed();
        const deployment = await deploy(seeded);
        await rollout(seeded, deployment, times);
        await expect(pruneRuntimeRecords()).resolves.toEqual({ snapshots: 0, artifacts: 0, specs: 0 });
        expect(await isKept(deployment)).toBe(true);
    });

    it("keeps those of an App with an open task, which names its bundle only in its payload", async () => {
        const seeded = await seed();
        const deployment = await deploy(seeded);
        const open = await task(seeded, null);
        await expect(pruneRuntimeRecords()).resolves.toEqual({ snapshots: 0, artifacts: 0, specs: 0 });
        expect(await isKept(deployment)).toBe(true);

        await db().task.update({ where: { id: open.id }, data: { finishedAt: new Date() } });
        await expect(pruneRuntimeRecords()).resolves.toEqual({ snapshots: 0, artifacts: 1, specs: 1 });
    });

    it("keeps a bundle of a Replica's or a task's own, and a spec a pooler's Replica names", async () => {
        const seeded = await seed();
        const { appId, environmentId, serverId } = seeded;
        await db().runtimeSpec.create({ data: { specHash: "pooler", encryptedSpec: "encrypted", keptAt: WEEK_AGO } });
        await db().replica.create({
            data: { id: "r0123456789ab", appId, environmentId, serverId, role: "POOLER", runtimeSpecHash: "pooler" },
        });
        const { id: taskId } = await task(seeded, WEEK_AGO);
        await db().sealedArtifact.createMany({
            data: [
                { hash: "of-replica", serverId, replicaId: "r0123456789ab", sealed: SEALED },
                { hash: "of-task", serverId, taskId, sealed: SEALED },
            ],
        });
        await expect(pruneRuntimeRecords()).resolves.toEqual({ snapshots: 0, artifacts: 0, specs: 0 });
    });

    it("keeps a spec two Deployments share until neither names it, and one just kept again", async () => {
        const seeded = await seed();
        const first = await deploy(seeded);
        await deploy(seeded, { runtimeSpec: { connect: { specHash: `spec-${first}` } }, encryptedApp: "encrypted" });
        await expect(pruneRuntimeRecords()).resolves.toEqual({ snapshots: 0, artifacts: 1, specs: 0 });

        const spec = appRuntimeSpec(createTestApp(), `web@sha256:${"a".repeat(64)}`);
        const kept = await workloadDesiredService.keepSpec(spec);
        await db().runtimeSpec.update({ where: { specHash: kept }, data: { keptAt: WEEK_AGO } });
        await workloadDesiredService.keepSpec(spec);
        await expect(pruneRuntimeRecords()).resolves.toEqual({ snapshots: 0, artifacts: 0, specs: 0 });
        await db().runtimeSpec.update({ where: { specHash: kept }, data: { keptAt: WEEK_AGO } });
        await expect(pruneRuntimeRecords()).resolves.toEqual({ snapshots: 0, artifacts: 0, specs: 1 });
    });
});
