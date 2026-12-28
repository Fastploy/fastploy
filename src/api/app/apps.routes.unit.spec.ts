const mocks = vi.hoisted(() => ({
    serverCount: vi.fn(() => 2),
    resolve: vi.fn(),
    extended: vi.fn(),
    stored: vi.fn(),
    siblings: vi.fn(),
    fileMounts: vi.fn(),
    requestDeploy: vi.fn(),
    redeploy: vi.fn(),
    issueDeployHook: vi.fn(),
    variables: vi.fn(),
    vaultLink: vi.fn(),
    pending: vi.fn(),
    changes: vi.fn(),
    kept: vi.fn(),
    hasAny: vi.fn(),
    running: vi.fn(),
    runningCommit: vi.fn(),
    fileSource: vi.fn(),
    membership: vi.fn(),
    history: vi.fn(),
    entry: vi.fn(),
    stop: vi.fn(),
    start: vi.fn(),
    restart: vi.fn(),
    cancel: vi.fn(),
    cancelStack: vi.fn(),
    head: vi.fn(),
    events: vi.fn(),
    replicas: vi.fn(),
    monitoring: vi.fn(),
    series: vi.fn(),
    markers: vi.fn(),
    live: vi.fn(),
    replicaCpu: vi.fn(),
    alertLevels: vi.fn(),
    connections: vi.fn(),
}));
vi.mock("@/api/resolvers", () => ({ resolve: mocks.resolve }));
vi.mock("@/api/authorize", () => ({ authorize: vi.fn(), requireOperator: vi.fn() }));
vi.mock("@/server/apps/app.service", () => ({
    default: {
        getExtendedById: mocks.extended,
        getById: mocks.stored,
        getNamesByProjectId: mocks.siblings,
        getByIdOrUndefined: vi.fn(),
        countPushDeploySiblings: async () => 2,
        getFileMountsWithContent: mocks.fileMounts,
        requestDeploy: mocks.requestDeploy,
        redeployPrevious: mocks.redeploy,
        issueDeployHookId: mocks.issueDeployHook,
    },
}));
vi.mock("@/server/apps/app-variables.service", () => ({ default: { getViews: mocks.variables } }));
vi.mock("@/server/apps/app-git-ssh-key.service", () => ({ default: { getPublicKey: async () => undefined } }));
vi.mock("@/server/apps/monitoring.service", () => ({ default: { getMonitoringForApp: mocks.monitoring } }));
vi.mock("@/server/backups/backup-policy.service", () => ({ default: { getForApp: async () => [] } }));
vi.mock("@/server/compute/compute.service", () => ({
    default: { getComputeForEnvironment: async () => ({ id: "compute-1" }) },
}));
vi.mock("@/server/connections/container-registry-connection.service", () => ({ default: { getAll: async () => [] } }));
vi.mock("@/server/connections/git-connection.service", () => ({ default: { getAll: async () => [] } }));
vi.mock("@/server/connections/github-app.service", () => ({
    default: { getInstallations: async () => [], getBranchHead: mocks.head },
}));
vi.mock("@/server/connections/object-storage-connection.service", () => ({ default: { getAll: async () => [] } }));
vi.mock("@/server/connections/zeeli-vault-link.service", () => ({ default: { getView: mocks.vaultLink } }));
vi.mock("@/server/deployments/app-deployment.service", () => ({
    default: {
        hasAny: mocks.hasAny,
        getRunningRevision: mocks.running,
        getRunningCommit: mocks.runningCommit,
        getFileSource: mocks.fileSource,
    },
}));
vi.mock("@/server/deployments/deployment.service", () => ({
    default: {
        getDeploymentHistory: mocks.history,
        getDeploymentHistoryEntryById: mocks.entry,
        stopApp: mocks.stop,
        startApp: mocks.start,
        restartApp: mocks.restart,
    },
}));
vi.mock("@/server/deployments/deployment-cancel.service", () => ({
    default: { cancel: mocks.cancel, cancelStack: mocks.cancelStack },
}));
vi.mock("@/server/deployments/deployment-origin.utils", () => ({
    originOf: async (_identity: unknown, trigger: string) => ({ trigger, triggeredBy: "Alex" }),
    actorName: async () => "Alex",
}));
vi.mock("@/server/deployments/project-deployment.service", () => ({
    default: { getPending: mocks.pending, changesOf: mocks.changes, keptRevision: mocks.kept },
}));
vi.mock("@/server/apps/app-event.service", () => ({ default: { listForApp: mocks.events } }));
vi.mock("@/server/runtime/runtime-client", () => ({ default: { liveReplicas: mocks.replicas } }));
vi.mock("@/server/metrics/metrics-history.service", () => ({
    default: { appSeries: mocks.series, deploymentMarkers: mocks.markers },
    appLivePoint: (usage: { points: Record<string, object> }, appId: string) => usage.points[appId],
}));
vi.mock("@/server/metrics/usage-sampler.service", () => ({
    default: { live: mocks.live, liveReplicaCpu: mocks.replicaCpu },
}));
vi.mock("@/server/alerts/usage-alert.service", () => ({ default: { appAlertLevels: mocks.alertLevels } }));
/** A Compute with this many Servers, as the Environments of the App's Project carry it. */
const servers = (nodes: number) => ({ _count: { nodes } });
vi.mock("@/server/projects/environment.service", () => ({
    default: {
        getAllForProjectWithServers: async () => [
            { id: "demo-environment", name: "Production", type: "PRODUCTION", compute: servers(mocks.serverCount()) },
            { id: "eu", name: "Production EU", type: "PRODUCTION", compute: servers(1) },
            { id: "staging", name: "Staging", type: "STAGING", compute: servers(1) },
            { id: "pr-7", name: "PR 7", type: "PREVIEW", compute: servers(1) },
        ],
    },
}));
vi.mock("@/server/stacks/stack.service", () => ({ default: { getAppMembership: mocks.membership } }));
vi.mock("@/server/projects/project-connections.service", () => ({
    default: { forEnvironments: mocks.connections },
}));
vi.mock("@/server/signals/rollout.signal", () => ({ rolloutSignal: { publish: vi.fn() } }));

import { createTestApp } from "@/__tests__/app-test.utils";
import { rolloutSignal } from "@/server/signals/rollout.signal";
import { DeploymentFailedException } from "@/shared/model/service.exception.model";
import type { UserSession } from "@/shared/model/sim-session.model";
import { appRoutesUnderTest, TEST_SESSION } from "./app-routes-test.utils";
import { appsRoutes } from "./apps.routes";

const APP = "demo-app";
const DEPLOYMENT = "7d0c2f8e-4b1a-4c3e-9f6d-2a5b8c1e0f3a";
const STACK = "0f5c1f2e-8f3b-4f0e-9d7a-2b1c3d4e5f60";
const call = appRoutesUnderTest(appsRoutes);

const developer = (permission: "READ" | "READWRITE"): UserSession =>
    ({
        ...TEST_SESSION,
        organizationRole: "member",
        userGroup: {
            name: "developer",
            roleProjectPermissions: [
                {
                    projectId: "demo-project",
                    project: { apps: [{ id: APP }, { id: "secret-app" }] },
                    roleAppPermissions: [{ appId: APP, permission }],
                },
            ],
        },
    }) as UserSession;

beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolve.mockResolvedValue({
        rows: {
            app: {
                id: APP,
                projectId: "demo-project",
                environmentId: "demo-environment",
                appType: "APP",
                sourceType: "GITHUB",
                githubRepositoryOwner: "acme",
                githubRepositoryName: "shop",
                gitBranch: "main",
                deployHookIdHash: "deployment-secret-hash",
            },
            stack: { id: STACK },
        },
        subject: {},
    });
    mocks.extended.mockResolvedValue(
        createTestApp({
            healthCheckHttpHeadersJson: JSON.stringify([{ name: "Authorization", value: "Bearer probe-token" }]),
            gitUsername: "deploy-bot",
        }),
    );
    mocks.stored.mockResolvedValue({ deployHookIdHash: "deployment-secret-hash" });
    mocks.fileMounts.mockResolvedValue([
        {
            id: "mount-1",
            containerMountPath: "/etc/app.env",
            content: "password=secret",
            appId: APP,
            createdAt: new Date(0),
            updatedAt: new Date(0),
        },
    ]);
    mocks.pending.mockResolvedValue([
        { appId: APP, name: "Demo App", changes: ["Variables"], isNew: false, variables: ["DATABASE_URL"] },
    ]);
    mocks.hasAny.mockResolvedValue(true);
    mocks.vaultLink.mockResolvedValue(null);
    mocks.membership.mockResolvedValue(undefined);
    mocks.siblings.mockResolvedValue([
        { id: APP, name: "Demo App", environmentId: "demo-environment", appType: "APP", iconSource: null },
        { id: "secret-app", name: "Secret", environmentId: "demo-environment", appType: "POSTGRES", iconSource: null },
    ]);
    mocks.connections.mockResolvedValue(
        new Map([
            [
                "demo-environment",
                [
                    { source: APP, target: "secret-app", variables: ["DATABASE_URL", "DB_HOST"] },
                    { source: "secret-app", target: APP, variables: [] },
                ],
            ],
        ]),
    );
    mocks.variables.mockImplementation(async (_appId: string, editable: boolean) => {
        const view = (name: string) =>
            editable ? { names: [name], form: { variables: `${name}=secret`, revision: "r1" } } : { names: [name] };
        return { app: view("TOKEN"), preview: view("PREVIEW_TOKEN") };
    });
});

describe("the App page", () => {
    it.each(["READ", "READWRITE"] as const)(
        "gives a %s developer the App as they may see it, and the Project's Apps they may read",
        async (permission) => {
            const page = appRoutesUnderTest(appsRoutes, developer(permission));
            const { status, body } = await page("GET", `/apps/${APP}`);
            expect(status).toBe(200);
            const answer = body as {
                app: object;
                role: string;
                projectApps: unknown[];
                stackMembership: unknown;
                previewSource: unknown;
                connectsTo: unknown[];
                usedBy: unknown[];
            };
            expect(answer.role).toBe(permission);
            // The database is drawn only for those who may read it.
            expect(answer.connectsTo).toEqual([]);
            expect(answer.usedBy).toEqual([]);
            expect(answer.stackMembership).toBeNull();
            expect(answer.previewSource).toBeNull();
            expect(answer.projectApps).toEqual([
                { id: APP, name: "Demo App", environmentId: "demo-environment", appType: "APP", iconSource: null },
            ]);
            const app = JSON.stringify(answer.app);
            expect(app).not.toContain("deployHookIdHash");
            expect(app.includes("probe-token")).toBe(permission === "READWRITE");
            expect(app.includes("deploy-bot")).toBe(permission === "READWRITE");
            expect(app).toContain("Authorization");
        },
    );

    it("lists the Apps this App reaches and those that reach it, as the canvas draws them, with the variables", async () => {
        const { body } = await call("GET", `/apps/${APP}`);
        expect(body).toMatchObject({
            connectsTo: [{ appId: "secret-app", name: "Secret", variables: ["DATABASE_URL", "DB_HOST"] }],
            usedBy: [{ appId: "secret-app", name: "Secret", variables: [] }],
        });
        expect(mocks.connections).toHaveBeenCalledWith(TEST_SESSION.organizationId, ["demo-environment"]);
    });

    it.each(["READ", "READWRITE"] as const)(
        "gates file contents, the Webhook, variable values and pending changes for a %s developer",
        async (permission) => {
            const writer = permission === "READWRITE";
            const page = appRoutesUnderTest(appsRoutes, developer(permission));
            const { status, body } = await page("GET", `/apps/${APP}/settings`);
            expect(status).toBe(200);
            const answer = body as Record<string, unknown> & {
                writable?: { hasDeployHook: boolean; fileMounts: { content: string }[] };
                environmentCount: number;
                previews: { environments: unknown[]; variables: unknown };
            };
            expect(answer.writable?.hasDeployHook).toBe(writer ? true : undefined);
            expect(answer.writable?.fileMounts.map(({ content }) => content)).toEqual(
                writer ? ["password=secret"] : undefined,
            );
            expect(JSON.stringify(answer)).not.toContain("deployment-secret-hash");
            expect(mocks.stored).not.toHaveBeenCalled();
            expect(mocks.variables).toHaveBeenCalledExactlyOnceWith(APP, writer);
            expect(JSON.stringify(answer.variables).includes("secret")).toBe(writer);
            expect(JSON.stringify(answer.previews.variables).includes("secret")).toBe(writer);
            // Previews run in another Environment that is neither production nor a pull request's own.
            expect(answer.environmentCount).toBe(4);
            expect(answer.previews.environments).toEqual([{ id: "staging", name: "Staging" }]);
            expect(answer.pushDeploySiblings).toBe(2);
            expect(mocks.vaultLink).toHaveBeenCalledWith("org-1", "demo-environment");
            expect(answer.undeployed).toEqual(writer ? ["Variables"] : undefined);
            expect(answer.undeployedVariables).toEqual(writer ? ["DATABASE_URL"] : undefined);
            expect(mocks.pending).toHaveBeenCalledTimes(writer ? 1 : 0);
        },
    );

    it("withholds credentials of the Organization's connections whatever the services returned", async () => {
        const storage = await import("@/server/connections/object-storage-connection.service");
        vi.spyOn(storage.default, "getAll").mockResolvedValueOnce([
            {
                id: "s-1",
                organizationId: "org-1",
                name: "Bucket",
                bucketName: "b",
                endpoint: "https://s3.example.test",
                region: "eu",
                usePathStyle: true,
                storageClass: null,
                managed: false,
                encryptedAccessKeyId: "v1:key",
                encryptedSecretKey: "v1:secret",
                roleArn: null,
                cloudflareTokenAccountId: null,
                deletedAt: null,
                createdAt: new Date(0),
                updatedAt: new Date(0),
            },
        ]);
        const { body } = await call("GET", `/apps/${APP}/settings`);
        expect(JSON.stringify(body)).not.toContain("v1:");
    });

    it("answers the commit and branch the running Deployment was built from, with its page", async () => {
        const running = { hash: "f".repeat(40), branch: "feature/search", url: "https://github.com/acme/web/commit/f" };
        mocks.runningCommit.mockResolvedValueOnce(running);
        const { body } = await call("GET", `/apps/${APP}/settings`);
        expect((body as { runningCommit?: unknown }).runningCommit).toEqual(running);
        expect(mocks.runningCommit).toHaveBeenCalledWith(APP);
    });

    it("counts the Servers of the App's Compute, which Replica placement needs two of", async () => {
        mocks.serverCount.mockReturnValueOnce(3);
        const { body } = await call("GET", `/apps/${APP}/settings`);
        expect((body as { serverCount?: unknown }).serverCount).toBe(3);
    });

    it("names each Backup schedule's Storage Connection, and Fastploy Backups once this installation no longer offers it", async () => {
        const storage = await import("@/server/connections/object-storage-connection.service");
        const backups = await import("@/server/backups/backup-policy.service");
        vi.spyOn(storage.default, "getAll").mockResolvedValueOnce([
            {
                id: "s-1",
                organizationId: "org-1",
                name: "Bucket",
                bucketName: "b",
                endpoint: "https://s3.example.test",
                region: "eu",
                usePathStyle: true,
                storageClass: null,
                managed: false,
                encryptedAccessKeyId: "",
                encryptedSecretKey: "",
                roleArn: null,
                cloudflareTokenAccountId: null,
                deletedAt: null,
                createdAt: new Date(0),
                updatedAt: new Date(0),
            },
        ]);
        const schedule = (id: string, storageConnectionId: string) => ({
            id,
            organizationId: "org-1",
            computeId: "compute-1",
            environmentId: "demo-environment",
            appId: APP,
            volumeId: null,
            storageConnectionId,
            name: id,
            kind: "DATABASE_LOGICAL",
            databaseEngine: "POSTGRESQL",
            databaseVersion: null,
            schedule: "0 2 * * *",
            enabled: true,
            maxAttempts: 3,
            walUpload: "EVERY_MINUTE",
            verificationMode: "AFTER_BACKUP",
            verificationSchedule: null,
            retentionMode: "COUNT",
            retentionCount: 7,
            retentionDays: null,
            keepHourly: null,
            keepDaily: null,
            keepWeekly: null,
            keepMonthly: null,
            keepYearly: null,
            deletedAt: null,
            createdAt: new Date(0),
            updatedAt: new Date(0),
            lastRun: null,
            nextRunAt: new Date("2026-12-14T02:00:00Z"),
        });
        vi.spyOn(backups.default, "getForApp").mockResolvedValueOnce([schedule("own", "s-1"), schedule("ours", "s-2")]);

        const { body } = await call("GET", `/apps/${APP}/settings`);
        const { volumeBackups } = body as { volumeBackups: { name: string; storageConnection: unknown }[] };
        expect(volumeBackups.map(({ name, storageConnection }) => [name, storageConnection])).toEqual([
            ["own", { name: "Bucket", managed: false }],
            ["ours", { name: "Fastploy Backups", managed: true }],
        ]);
    });

    it("says no deploy is waiting for an App that never deployed", async () => {
        mocks.hasAny.mockResolvedValue(false);
        const { body } = await call("GET", `/apps/${APP}/settings`);
        expect((body as { undeployed?: string[] }).undeployed).toBeUndefined();
    });

    it("says why the App can't deploy, whether or not it ever deployed", async () => {
        const problem = "DATABASE_URL references db, which has no password.";
        mocks.pending.mockResolvedValue([{ appId: APP, name: "Demo App", changes: [], isNew: false, problem }]);
        const deployed = (await call("GET", `/apps/${APP}/settings`)).body as Record<string, unknown>;
        expect(deployed).toMatchObject({ undeployed: [], undeployedProblem: problem });
        mocks.hasAny.mockResolvedValue(false);
        const fresh = (await call("GET", `/apps/${APP}/settings`)).body as Record<string, unknown>;
        expect(fresh.undeployedProblem).toBe(problem);
    });
});

describe("deploying", () => {
    it("records a deploy with changes as a deploy, and one without as a redeploy", async () => {
        mocks.requestDeploy.mockResolvedValue(DEPLOYMENT);
        mocks.changes.mockResolvedValueOnce(["Variables", "Last deploy failed"]);
        const deployed = await call("POST", `/apps/${APP}/deploy`, { deploymentId: DEPLOYMENT });
        expect(deployed).toEqual({ status: 200, body: { deploymentId: DEPLOYMENT } });
        expect(mocks.changes).toHaveBeenCalledWith("org-1", APP);
        expect(mocks.requestDeploy).toHaveBeenLastCalledWith(APP, false, DEPLOYMENT, undefined, {
            trigger: "deploy",
            triggeredBy: "Alex",
        });

        mocks.changes.mockResolvedValueOnce(["Last deploy failed"]);
        await call("POST", `/apps/${APP}/deploy`, { forceBuild: true });
        expect(mocks.requestDeploy).toHaveBeenLastCalledWith(APP, true, undefined, undefined, {
            trigger: "redeploy",
            triggeredBy: "Alex",
        });

        expect((await call("POST", `/apps/${APP}/deploy`, { deploymentId: "not-a-uuid" })).status).toBe(422);
    });

    it("answers a deploy whose attempt will be tried again as started, and one that failed for good as failed", async () => {
        mocks.changes.mockResolvedValue(["Variables"]);
        mocks.requestDeploy.mockResolvedValueOnce(DEPLOYMENT);
        expect(await call("POST", `/apps/${APP}/deploy`, {})).toEqual({
            status: 200,
            body: { deploymentId: DEPLOYMENT },
        });

        mocks.requestDeploy.mockRejectedValueOnce(new DeploymentFailedException("There is no Dockerfile on main."));
        const failed = await call("POST", `/apps/${APP}/deploy`, {});
        expect(failed.status).toBe(400);
        expect(JSON.stringify(failed.body)).toContain("There is no Dockerfile on main.");
    });

    it("deploys changed settings with the commit the App runs, and a rebuild with the newest", async () => {
        const revision = { gitCommitHash: "c".repeat(40), gitCommitMessage: "fix" };
        mocks.changes.mockResolvedValue(["Variables"]);
        mocks.kept.mockResolvedValue(revision);
        mocks.requestDeploy.mockResolvedValue(DEPLOYMENT);
        await call("POST", `/apps/${APP}/deploy`, {});
        expect(mocks.kept).toHaveBeenCalledWith(APP, ["Variables"]);
        expect(mocks.requestDeploy).toHaveBeenLastCalledWith(APP, false, undefined, revision, expect.anything());

        mocks.kept.mockClear();
        await call("POST", `/apps/${APP}/deploy`, { forceBuild: true });
        expect(mocks.kept).not.toHaveBeenCalled();
    });

    it("records a rollback as one, naming what it goes back to", async () => {
        mocks.entry.mockResolvedValueOnce({ deploymentId: DEPLOYMENT, status: "SHUTDOWN", image: "nginx:1" });
        mocks.redeploy.mockResolvedValue("new");
        const path = `/apps/${APP}/deployments/${DEPLOYMENT}/rollback`;
        expect(await call("POST", path, {})).toEqual({
            status: 200,
            body: { deploymentId: "new", message: "Rolling back to nginx:1." },
        });
        expect(mocks.redeploy).toHaveBeenCalledWith(APP, DEPLOYMENT, { trigger: "rollback", triggeredBy: "Alex" });

        mocks.entry.mockResolvedValueOnce(undefined);
        const gone = await call("POST", path, {});
        expect(gone.status).toBe(400);
        expect(JSON.stringify(gone.body)).toContain("no longer available");
    });

    it.each(["ERROR", "BUILDING", "CANCELLED"])("refuses to roll back to a Deployment that is %s", async (status) => {
        mocks.redeploy.mockClear();
        mocks.entry.mockResolvedValueOnce({ deploymentId: DEPLOYMENT, status, gitCommit: "abcdef1234" });
        const refused = await call("POST", `/apps/${APP}/deployments/${DEPLOYMENT}/rollback`, {});
        expect(refused.status).toBe(400);
        expect(JSON.stringify(refused.body)).toContain("never ran, so it has no image to go back to");
        expect(mocks.redeploy).not.toHaveBeenCalled();
    });

    it("cancels an App's Deployment and a Stack's, naming who did", async () => {
        expect((await call("POST", `/apps/${APP}/deployments/${DEPLOYMENT}/cancel`, {})).status).toBe(200);
        expect(mocks.cancel).toHaveBeenCalledWith(APP, DEPLOYMENT, "Alex");
        expect((await call("POST", `/stacks/${STACK}/deployment/cancel`, {})).status).toBe(200);
        expect(mocks.cancelStack).toHaveBeenCalledWith(expect.objectContaining({ type: "session" }), STACK, "Alex");
    });

    it("names the running commit and its branch's head for the deploy button, asking GitHub only when one runs", async () => {
        const app = { id: APP, sourceType: "GITHUB" };
        mocks.stored.mockResolvedValue(app);
        mocks.changes.mockResolvedValue(["Variables"]);
        mocks.running.mockResolvedValueOnce({ gitCommitHash: "abc" });
        mocks.head.mockResolvedValue("def");
        expect((await call("GET", `/apps/${APP}/deploy-state`)).body).toEqual({
            changes: ["Variables"],
            runningCommit: "abc",
            branchHead: "def",
        });
        expect(mocks.head).toHaveBeenCalledWith("org-1", app);

        mocks.head.mockClear();
        mocks.running.mockResolvedValueOnce(null);
        expect((await call("GET", `/apps/${APP}/deploy-state`)).body).toEqual({ changes: ["Variables"] });
        expect(mocks.head).not.toHaveBeenCalled();
    });

    it("tells where a fastploy.yaml App's Deployment took its settings from, and null for any other", async () => {
        const source = { service: "web", path: "fastploy.yaml", commit: "abc", url: "https://x.test", keys: ["port"] };
        mocks.fileSource.mockResolvedValueOnce(source).mockResolvedValueOnce(undefined);
        const path = `/apps/${APP}/deployments/${DEPLOYMENT}/file-source`;
        expect((await call("GET", path)).body).toEqual(source);
        expect((await call("GET", path)).status).toBe(200);
        expect(mocks.fileSource).toHaveBeenCalledWith(APP, DEPLOYMENT);
    });
});

describe("running the App", () => {
    it("stops and starts the App as it is stored", async () => {
        const app = createTestApp();
        mocks.extended.mockResolvedValue(app);
        expect((await call("POST", `/apps/${APP}/stop`, {})).status).toBe(200);
        expect(mocks.stop).toHaveBeenCalledWith(app);
        expect((await call("POST", `/apps/${APP}/start`, {})).status).toBe(200);
        expect(mocks.start).toHaveBeenCalledWith(app);
    });

    it("restarts an App without waiting, and follows the rollout so its Deployment records how it ends", async () => {
        const app = createTestApp();
        mocks.extended.mockResolvedValue(app);
        mocks.restart.mockResolvedValue("deploy-3");
        expect((await call("POST", `/apps/${APP}/restart`, {})).status).toBe(200);
        expect(mocks.restart).toHaveBeenCalledWith(app, false);
        expect(rolloutSignal.publish).toHaveBeenCalledWith({ appId: APP, deploymentId: "deploy-3" });
    });

    it("replaces the Deploy hook and answers its ID only when one was made", async () => {
        mocks.issueDeployHook.mockResolvedValueOnce({ created: true, deployHookId: "hook-1" });
        expect((await call("POST", `/apps/${APP}/deploy-hook`, {})).body).toEqual({ deployHookId: "hook-1" });
        expect(mocks.issueDeployHook).toHaveBeenCalledWith(APP, true);
        mocks.issueDeployHook.mockResolvedValueOnce({ created: false });
        expect((await call("POST", `/apps/${APP}/deploy-hook`, {})).body).toEqual({});
    });

    it("lists the Deployments, Replicas, events and usage of the App in its Environment", async () => {
        mocks.history.mockResolvedValue([{ deploymentId: DEPLOYMENT, status: "DEPLOYED", createdAt: new Date(0) }]);
        mocks.replicas.mockResolvedValue([
            {
                id: "r-web1",
                replicaId: "r-web1",
                appId: APP,
                environmentId: "demo-environment",
                serverId: "server-1",
                serverName: "server-1",
                desiredState: "DRAIN",
                phase: "RUNNING",
                ready: true,
                restarts: 1,
                serverReach: "LOST",
            },
        ]);
        mocks.events.mockResolvedValue([
            {
                id: "e1",
                replica: "r-web1",
                eventTime: new Date(0),
                note: "The container started.",
                reason: "STARTED",
                type: "Normal",
                count: 1,
            },
        ]);
        mocks.monitoring.mockResolvedValue({
            cpuPercent: 1,
            cpuAbsolutCores: 0.1,
            ramPercent: 2,
            ramAbsolutBytes: 1024,
        });

        expect((await call("GET", `/apps/${APP}/deployments`)).body).toEqual([
            { deploymentId: DEPLOYMENT, status: "DEPLOYED", createdAt: new Date(0).toISOString() },
        ]);
        expect(mocks.history).toHaveBeenCalledWith(APP);
        expect((await call("GET", `/apps/${APP}/replicas`)).body).toEqual([
            {
                replicaId: "r-web1",
                serverName: "server-1",
                phase: "RUNNING",
                ready: true,
                draining: true,
                restarts: 1,
                serverReach: "LOST",
            },
        ]);
        expect(mocks.replicas).toHaveBeenCalledWith(APP);
        expect((await call("GET", `/apps/${APP}/events`)).body).toEqual([
            expect.objectContaining({ id: "e1", eventTime: new Date(0).toISOString() }),
        ]);
        expect(mocks.events).toHaveBeenCalledWith(APP);
        expect((await call("GET", `/apps/${APP}/resources`)).body).toMatchObject({ ramAbsolutBytes: 1024 });
    });

    it("charts the App's history over a known range, and its usage now when the Compute reports it", async () => {
        mocks.series.mockResolvedValue([]);
        mocks.markers.mockResolvedValue([{ at: 1, label: "Deploy", result: "succeeded" }]);
        const alertLevels = { cpuPercent: 90, memoryPercent: null, serverErrorsPercent: 5 };
        mocks.alertLevels.mockResolvedValue(alertLevels);
        expect((await call("GET", `/apps/${APP}/metrics?range=24h`)).body).toEqual({
            points: [],
            markers: [{ at: 1, label: "Deploy", result: "succeeded" }],
            alertLevels,
        });
        expect(mocks.series).toHaveBeenCalledWith(APP, "24h");
        expect((await call("GET", `/apps/${APP}/metrics?range=1y`)).status).toBe(422);

        mocks.live.mockResolvedValueOnce(undefined);
        expect((await call("GET", `/apps/${APP}/metrics/live`)).body).toBeNull();
        expect(mocks.live).toHaveBeenCalledWith("compute-1");

        mocks.replicaCpu.mockResolvedValueOnce([{ replicaId: "r1", cpuCores: 0.12 }]);
        expect((await call("GET", `/apps/${APP}/metrics/live/replicas`)).body).toEqual([
            { replicaId: "r1", cpuCores: 0.12 },
        ]);
        expect(mocks.replicaCpu).toHaveBeenCalledWith("compute-1", APP);
    });
});
