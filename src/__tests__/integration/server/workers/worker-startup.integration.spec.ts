import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import { processRole } from "@/server/config/platform-config";
import controlPlaneHealthService from "@/server/platform/control-plane-health.service";
import { closeListenConnection } from "@/server/signals/notify";
import { stackLifecycleSignal } from "@/server/signals/stack-lifecycle.signal";
import scheduleService from "@/worker/jobs/schedule.service";
import { runWorker, startWorker, stopWorker } from "@/worker/main";

/** The schedules every worker runs; each backup policy and a running key rotation add one of their own. */
const SCHEDULES = [
    "activity-retention",
    "agent-request-nonces",
    "agent-sessions",
    "agent-work",
    "alerts-check",
    "alerts-usage",
    "alerts-volumes",
    "app-deletion-reconciler",
    "app-domain-reconcile",
    "app-events-prune",
    "autoscaler",
    "backup-defaults",
    "backup-reconcile",
    "backup-schedules",
    "builds",
    "certificate-issue",
    "compute-credentials",
    "compute-registry",
    "compute-status",
    "compute-storage-usage",
    "control-plane-heartbeat",
    "cron-job-placement",
    "daily-logs-to-file",
    "daily-maintenance",
    "deployment-image-copies",
    "deployment-sealing",
    "environment-previews",
    "fastploy-backups-sweep",
    "job-runs",
    "metrics-collect",
    "metrics-prune",
    "metrics-roll-up",
    "node-cleanup-reconciler",
    "pooled-databases",
    "postgres-images",
    "postgres-upgrades",
    "queued-pushes",
    "rate-limit-buckets",
    "record-retention",
    "registry-cleanup",
    "replica-spread",
    "replication-slots",
    "runtime-deployments",
    "runtime-rollouts",
    "server-exposure-scan",
    "server-health",
    "server-loss-recoveries",
    "server-mesh",
    "stack-operations",
    "system-update-runner",
    "traffic-blocking",
    "volume-moves",
    "worker-heartbeat",
    "zeeli-vault-changes",
];

describe("the worker started with FP_ROLE=all", () => {
    const ctx = createPrismaTestContext("worker-startup");

    afterEach(() => stopWorker());
    afterAll(() => closeListenConnection());

    it("recovers interrupted work from the database, then runs every schedule until it stops", async () => {
        expect(processRole({})).toBe("all");
        const { organization, compute } = await createTestOrganizationAndCompute("worker-startup");
        const { project, environment } = await createTestProjectAndEnvironment(
            "worker-startup",
            organization.id,
            compute.id,
        );
        const client = ctx.getDataAccess().client;
        const stack = await client.stack.create({
            data: {
                name: "platform",
                organizationId: organization.id,
                projectId: project.id,
                environmentId: environment.id,
                lifecycleStatus: "STOPPING",
            },
        });
        // A stop the last process began and never finished.
        const interrupted = await client.stackLifecycleOperation.create({
            data: { stackId: stack.id, type: "STOP", status: "RUNNING", requestedDesiredState: "STOPPED" },
        });

        await startWorker();

        await vi.waitFor(
            async () =>
                expect(
                    await client.stackLifecycleOperation.findUniqueOrThrow({ where: { id: interrupted.id } }),
                ).toMatchObject({ status: "ERROR", errorMessage: "Deploy the Stack again first." }),
            { timeout: 10_000 },
        );
        expect(scheduleService.getAllJobs().toSorted()).toEqual(SCHEDULES);

        // A request queues the next operation and signals; the worker claims and runs it.
        const queued = await client.stackLifecycleOperation.create({
            data: { stackId: stack.id, type: "START", requestedDesiredState: "RUNNING" },
        });
        await stackLifecycleSignal.publish({ operationId: queued.id });
        await vi.waitFor(
            async () =>
                expect(
                    await client.stackLifecycleOperation.findUniqueOrThrow({ where: { id: queued.id } }),
                ).toMatchObject({ status: "ERROR", errorMessage: "Deploy the Stack again first." }),
            { timeout: 10_000 },
        );

        await stopWorker();
        expect(scheduleService.getAllJobs()).toEqual([]);
    });

    it("is healthy for /api/health while its heartbeat is fresh, and not once it is a minute old", async () => {
        const { compute } = await createTestOrganizationAndCompute("worker-health");
        const client = ctx.getDataAccess().client;
        expect(await controlPlaneHealthService.problems()).toEqual(["heartbeat"]);

        await startWorker();

        expect(await controlPlaneHealthService.problems()).toEqual([]);
        expect(await controlPlaneHealthService.problems(new Date(Date.now() + 61_000))).toEqual(["heartbeat"]);
        const [heartbeat] = await client.workerHeartbeat.findMany();
        expect(heartbeat).toMatchObject({ listenReconnects: 0, schedules: { overdue: [] } });

        // A ready Compute with an Agent and no watches is no problem of the control plane's: only the heartbeat counts.
        await client.compute.update({
            where: { id: compute.id },
            data: { agentCredentialHash: `hash-${compute.id}` },
        });
        expect(await controlPlaneHealthService.problems()).toEqual([]);
    });

    it("runs in the API's process only while that process holds the worker lock", async () => {
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        const stop = runWorker({ exitOnLoss: false });

        await vi.waitFor(() => expect(scheduleService.getAllJobs().toSorted()).toEqual(SCHEDULES), {
            timeout: 10_000,
        });

        await stop();
        expect(scheduleService.getAllJobs()).toEqual([]);
    });
});
