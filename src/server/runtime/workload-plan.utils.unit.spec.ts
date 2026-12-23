import { createTestApp } from "@/__tests__/app-test.utils";
import { workloadsDesiredZodModel } from "@/shared/agent-protocol/v1/runtime";
import { appRuntimeSpec } from "./runtime-spec.utils";
import { type PlanCronJob, type PlanReplica, withGeneration, workloadPlan } from "./workload-plan.utils";

const contentZodModel = workloadsDesiredZodModel.omit({ generation: true });

const spec = appRuntimeSpec(createTestApp(), `ghcr.io/acme/web:1@sha256:${"b".repeat(64)}`);

const replica = (id: string, overrides: Partial<PlanReplica> = {}): PlanReplica => ({
    id,
    appId: "app-1",
    environmentId: "env-1",
    role: "APP",
    desiredState: "RUN",
    priority: "PRODUCTION",
    spec,
    sealed: "c".repeat(64),
    ...overrides,
});

const cronJob = (id: string, overrides: Partial<PlanCronJob> = {}): PlanCronJob => ({
    id,
    appId: "app-1",
    environmentId: "env-1",
    priority: "PRODUCTION",
    schedule: "*/5 * * * *",
    command: "node report.js",
    spec,
    sealed: "c".repeat(64),
    timeoutSeconds: 3600,
    since: new Date("2026-12-08T10:00:00Z"),
    ...overrides,
});

describe("a Server's workloads document", () => {
    it("holds each Replica with its spec and the bundle sealed to the Server, as protocol 1 takes it", () => {
        const document = workloadPlan([
            replica("r-2", { desiredState: "DRAIN", priority: "PREVIEW", role: "POOLER" }),
            replica("r-1"),
        ]).document();
        expect(contentZodModel.parse(document)).toEqual(document);
        expect(document.replicas.map(({ id }) => id)).toEqual(["r-1", "r-2"]);
        expect(document.replicas[1]).toEqual({
            id: "r-2",
            app: "app-1",
            environment: "env-1",
            role: "POOLER",
            priority: "PREVIEW",
            state: "DRAIN",
            spec: { ...spec, sealed: "c".repeat(64), certificate: null },
            walStream: null,
        });
    });

    it("names the policy of a WAL stream, whose spool and credential its Agent gives it", () => {
        const document = workloadPlan([replica("r-wal", { role: "BACKUP", walStream: "policy-1" })]).document();
        expect(contentZodModel.parse(document)).toEqual(document);
        expect(document.replicas[0]).toMatchObject({ role: "BACKUP", walStream: { policy: "policy-1" } });
    });

    it("fills in the certificate a Replica serves, its revision naming the key by its chain, not its sealing", () => {
        const certificate = { path: "/etc/fastploy/tls", reload: ["mysql", "-e", "ALTER INSTANCE RELOAD TLS"] };
        const serving = (sealedKey: string, fingerprint = "f".repeat(64)) =>
            replica("r-1", {
                spec: { ...spec, certificate },
                certificate: {
                    chain: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n",
                    fingerprint,
                    seal: () => sealedKey,
                },
            });
        const plan = workloadPlan([serving("YWdlLWVuY3J5cHRpb24ub3JnL3YxCm9uY2U=")]);
        const { revision } = plan;
        const document = plan.document();
        expect(contentZodModel.parse(document)).toEqual(document);
        expect(document.replicas[0]?.spec.certificate).toEqual({
            ...certificate,
            chain: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n",
            sealedKey: "YWdlLWVuY3J5cHRpb24ub3JnL3YxCm9uY2U=",
        });
        expect(workloadPlan([serving("YWdlLWVuY3J5cHRpb24ub3JnL3YxCnR3aWNl")]).revision).toBe(revision);
        expect(workloadPlan([serving("YWdlLWVuY3J5cHRpb24ub3JnL3YxCm9uY2U=", "e".repeat(64))]).revision).not.toBe(
            revision,
        );
        expect(
            workloadPlan([replica("r-1", { spec: { ...spec, certificate } })]).document().replicas[0]?.spec.certificate,
        ).toBeNull();
    });

    it("keeps its revision while its Replicas stay the same, in any order, and changes it with any of them", () => {
        const { revision } = workloadPlan([replica("r-1"), replica("r-2")]);
        expect(revision).toMatch(/^sha256:[a-f0-9]{64}$/);
        expect(workloadPlan([replica("r-2"), replica("r-1")]).revision).toBe(revision);
        expect(workloadPlan([replica("r-1"), replica("r-2", { desiredState: "STOP" })]).revision).not.toBe(revision);
        expect(workloadPlan([replica("r-1"), replica("r-2", { sealed: "d".repeat(64) })]).revision).not.toBe(revision);
        expect(workloadPlan([replica("r-1"), replica("r-2", { role: "POOLER" })]).revision).not.toBe(revision);
        expect(workloadPlan([replica("r-1")]).revision).not.toBe(revision);
    });

    it("owns each fenceable workload at its epoch, ordered, and says whether it holds anything", () => {
        const ownership = [
            { workload: "postgres:db", epoch: 2 },
            { workload: "cron:backup", epoch: 3 },
        ];
        const plan = workloadPlan([], ownership);
        const { revision, empty } = plan;
        expect(plan.document().ownership).toEqual(plan.ownership);
        expect(plan.ownership).toEqual([
            { workload: "cron:backup", epoch: 3 },
            { workload: "postgres:db", epoch: 2 },
        ]);
        expect(workloadPlan([], ownership.toReversed()).revision).toBe(revision);
        expect(workloadPlan([], [{ workload: "cron:backup", epoch: 4 }]).revision).not.toBe(revision);
        expect(empty).toBe(false);
        expect(workloadPlan([]).empty).toBe(true);
        expect(workloadPlan([replica("r-1")]).empty).toBe(false);
    });

    it("carries each Cron job it fires with a task spec of its App's Deployment, ordered, as protocol 1 takes it", () => {
        const plan = workloadPlan([], [{ workload: "cron:job-1", epoch: 1 }], [cronJob("job-2"), cronJob("job-1")]);
        const { revision } = plan;
        const document = plan.document();
        expect(contentZodModel.parse(document)).toEqual(document);
        expect(document.cronJobs.map(({ id }) => id)).toEqual(["job-1", "job-2"]);
        expect(document.cronJobs[0]).toMatchObject({
            app: "app-1",
            environment: "env-1",
            schedule: "*/5 * * * *",
            command: "node report.js",
            timeoutSeconds: 3600,
            since: "2026-12-08T10:00:00.000Z",
            spec: {
                command: ["sh", "-c", "node report.js"],
                args: null,
                sealed: "c".repeat(64),
                startup: null,
                readiness: null,
                volumes: [],
            },
        });
        expect(workloadPlan([], [], [cronJob("job-1")]).empty).toBe(false);
        const moved = workloadPlan(
            [],
            [{ workload: "cron:job-1", epoch: 1 }],
            [cronJob("job-2"), cronJob("job-1", { since: new Date("2026-12-08T11:00:00Z") })],
        );
        expect(moved.revision).not.toBe(revision);
    });

    it("keeps the revision Agents compare with what they applied, and seals no key for it", () => {
        const seal = vi.fn(() => "sealed");
        const chain = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
        const certificate = { path: "/etc/fastploy/tls", reload: ["mysql", "-e", "ALTER INSTANCE RELOAD TLS"] };
        const plan = withGeneration(
            workloadPlan(
                [
                    replica("r-1", {
                        spec: { ...spec, certificate },
                        certificate: { chain, fingerprint: "f".repeat(64), seal },
                    }),
                ],
                [{ workload: "cron:job-1", epoch: 1 }],
                [cronJob("job-1")],
            ),
            7,
        );
        // Another value makes every Agent apply its document again, and fences what it runs until it did.
        expect(plan.revision).toBe("sha256:109d63c5125941b35de0f32dbc9a6ffef3a3f9d173e24e9711fe2d79716341b3");
        expect(plan.empty).toBe(false);
        expect(plan.ownership).toEqual([{ workload: "cron:job-1", epoch: 1 }]);
        expect(seal).not.toHaveBeenCalled();
        expect(plan.document().replicas[0]?.spec.certificate).toMatchObject({ chain, sealedKey: "sealed" });
        expect(seal).toHaveBeenCalledOnce();
    });

    it("puts the generation in the document and its revision, so the same content at another generation differs", () => {
        const content = workloadPlan([replica("r-1")]);
        const first = withGeneration(content, 7);
        expect(first.document()).toEqual({ generation: 7, ...content.document() });
        expect(first.revision).toMatch(/^sha256:[a-f0-9]{64}$/);
        expect(first.revision).not.toBe(content.revision);
        expect(withGeneration(workloadPlan([replica("r-1")]), 7).revision).toBe(first.revision);
        expect(withGeneration(content, 8).revision).not.toBe(first.revision);
    });
});
