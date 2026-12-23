const mocks = vi.hoisted(() => ({
    findApps: vi.fn(),
    findApp: vi.fn(),
    findDeployments: vi.fn(),
    newest: vi.fn(),
    lastDelivered: vi.fn(),
    findMembers: vi.fn(),
    snapshots: vi.fn(),
    requestDeploy: vi.fn(),
    deployStack: vi.fn(),
    decode: vi.fn(),
    pendingChanges: vi.fn(),
    changedVariables: vi.fn(() => [] as string[]),
    runningRevision: vi.fn(),
}));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            app: { findMany: mocks.findApps, findFirst: mocks.findApp },
            appDeployment: { findMany: mocks.findDeployments },
            stackMember: { findMany: mocks.findMembers },
        },
    },
}));
vi.mock("../apps/app.service", () => ({
    default: { getSnapshotsForEnvironment: mocks.snapshots, requestDeploy: mocks.requestDeploy },
}));
vi.mock("../stacks/stack.service", () => ({ default: { createReleaseAndDeploy: mocks.deployStack } }));
vi.mock("./app-deployment.service", () => ({
    decodeComparableSnapshot: mocks.decode,
    default: { getRunningRevision: mocks.runningRevision },
}));
vi.mock("./newest-deployment.utils", () => ({
    newestDeployments: mocks.newest,
    lastDeliveredIds: mocks.lastDelivered,
}));
vi.mock("@/server/deployments/app-pending-changes.utils", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/server/deployments/app-pending-changes.utils")>()),
    appPendingChanges: mocks.pendingChanges,
    changedVariableNames: mocks.changedVariables,
}));

import { DeploymentFailedException } from "@/shared/model/service.exception.model";
import projectDeploymentService from "./project-deployment.service";

const origin = { trigger: "deploy", triggeredBy: "Alex" } as const;

const app = (id: string, stacks: Array<{ stackId: string; name: string; mode?: string }> = []) => ({
    id,
    name: `App ${id}`,
    stackMemberships: stacks.map(({ stackId, name, mode = "IMPORTED" }) => ({
        stackId,
        stack: { name, configurationMode: mode },
    })),
});

describe("ProjectDeploymentService.deploy", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.requestDeploy.mockImplementation(async (id: string) => `deployment-${id}`);
        // Nothing pending unless a test says so.
        mocks.snapshots.mockResolvedValue({ snapshots: [], problems: new Map() });
        storedDeployments([]);
    });

    it("deploys complete imported groups together and every other App on its own", async () => {
        const group = { stackId: "stack-1", name: "Shop" };
        mocks.findApps.mockResolvedValue([
            app("web", [group]),
            app("api", [group]),
            app("worker", [{ stackId: "stack-2", name: "Jobs" }]),
            app("docs"),
        ]);
        mocks.findMembers.mockResolvedValue([
            { stackId: "stack-1", appId: "web" },
            { stackId: "stack-1", appId: "api" },
            { stackId: "stack-2", appId: "worker" },
            { stackId: "stack-2", appId: "scheduler" },
        ]);

        const results = await projectDeploymentService.deploy(
            "organization-1",
            "project-1",
            "environment-1",
            ["web", "api", "worker", "docs"],
            origin,
        );

        expect(mocks.findMembers).toHaveBeenCalledExactlyOnceWith({
            where: { stackId: { in: ["stack-1", "stack-2"] } },
            select: { stackId: true, appId: true },
        });
        expect(mocks.deployStack).toHaveBeenCalledExactlyOnceWith("organization-1", "stack-1");
        expect(mocks.requestDeploy.mock.calls.map(([id]) => id)).toEqual(["worker", "docs"]);
        expect(results).toEqual([
            { appId: "web", name: "App web" },
            { appId: "api", name: "App api" },
            { appId: "worker", name: "App worker", deploymentId: "deployment-worker" },
            { appId: "docs", name: "App docs", deploymentId: "deployment-docs" },
        ]);
    });

    it("reports failures per group and App without stopping the others", async () => {
        mocks.findApps.mockResolvedValue([app("web", [{ stackId: "stack-1", name: "Shop" }]), app("docs"), app("api")]);
        mocks.findMembers.mockResolvedValue([{ stackId: "stack-1", appId: "web" }]);
        mocks.deployStack.mockRejectedValue(new Error("Stack is busy."));
        mocks.requestDeploy.mockRejectedValueOnce("offline").mockResolvedValueOnce("deployment-api");

        const results = await projectDeploymentService.deploy(
            "organization-1",
            "project-1",
            "environment-1",
            ["web", "docs", "api"],
            origin,
        );

        expect(results).toEqual([
            { name: "Shop", error: "Stack is busy." },
            { appId: "docs", name: "App docs", error: "Deployment could not start." },
            { appId: "api", name: "App api", deploymentId: "deployment-api" },
        ]);
    });

    it("answers Deploy changes with each App's Deployment while it retries, and a failed one's reason", async () => {
        mocks.findApps.mockResolvedValue([app("web"), app("api")]);
        mocks.findMembers.mockResolvedValue([]);
        mocks.requestDeploy
            .mockResolvedValueOnce("deployment-web")
            .mockRejectedValueOnce(new DeploymentFailedException("There is no Dockerfile on main.", "BUILD"));

        const results = await projectDeploymentService.deploy(
            "organization-1",
            "project-1",
            "environment-1",
            ["web", "api"],
            origin,
        );

        expect(results).toEqual([
            { appId: "web", name: "App web", deploymentId: "deployment-web" },
            { appId: "api", name: "App api", error: "There is no Dockerfile on main." },
        ]);
    });

    it("rejects Apps that disappeared", async () => {
        mocks.findApps.mockResolvedValueOnce([app("web")]);
        await expect(
            projectDeploymentService.deploy("organization-1", "project-1", "environment-1", ["web", "api"], origin),
        ).rejects.toThrow("Some of these Apps were deleted. Refresh and try again.");
        expect(mocks.requestDeploy).not.toHaveBeenCalled();
    });

    it("deploys the Apps of a fastploy.yaml Stack each on its own", async () => {
        mocks.findApps.mockResolvedValueOnce([app("web", [{ stackId: "stack-1", name: "Shop", mode: "FILE" }])]);
        await projectDeploymentService.deploy("organization-1", "project-1", "environment-1", ["web"], origin);
        // Each says who deployed it.
        expect(mocks.requestDeploy).toHaveBeenCalledWith("web", false, undefined, undefined, origin);
    });

    it("keeps a Git App's running commit for changed settings, and builds the newest for a changed source", async () => {
        const revision = { gitCommitHash: "c".repeat(40), gitCommitMessage: "fix" };
        mocks.runningRevision.mockResolvedValue(revision);
        mocks.findApps.mockResolvedValue([app("web"), app("api"), app("docs")]);
        const pending = vi.spyOn(projectDeploymentService, "getPending").mockResolvedValueOnce([
            { appId: "web", name: "App web", changes: ["Variables"], isNew: false },
            { appId: "api", name: "App api", changes: ["Source", "Variables"], isNew: false },
            { appId: "docs", name: "App docs", changes: ["Last deploy failed"], isNew: false },
        ]);

        await projectDeploymentService.deploy(
            "organization-1",
            "project-1",
            "environment-1",
            ["web", "api", "docs"],
            origin,
        );

        expect(Object.fromEntries(mocks.requestDeploy.mock.calls.map(([id, , , kept]) => [id, kept]))).toEqual({
            web: revision,
            api: undefined,
            docs: undefined,
        });
        expect(mocks.runningRevision).toHaveBeenCalledExactlyOnceWith("web");
        pending.mockRestore();
    });
});

type DeploymentRow = {
    id: string;
    appId: string;
    sequence: number;
    status: string;
    errorMessage?: string;
    vaultDigest?: string;
};

const DELIVERED = ["APPLIED", "DEPLOYING", "PENDING", "BUILDING"];

/** Answers the reads of each App's newest Deployment as PostgreSQL would for these rows. */
function storedDeployments(rows: DeploymentRow[]) {
    const newestFirst = rows.toSorted((a, b) => b.sequence - a.sequence);
    const newestOf = (appIds: string[], candidates: DeploymentRow[]) =>
        candidates.filter(
            ({ appId }, index) =>
                appIds.includes(appId) && candidates.findIndex((row) => row.appId === appId) === index,
        );
    mocks.newest.mockImplementation(
        async (appIds: string[]) => new Map(newestOf(appIds, newestFirst).map((row) => [row.appId, row])),
    );
    mocks.lastDelivered.mockImplementation(async (appIds: string[]) =>
        newestOf(
            appIds,
            newestFirst.filter(({ status }) => DELIVERED.includes(status)),
        ).map(({ id }) => id),
    );
    mocks.findDeployments.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) =>
        rows
            .filter(({ id }) => where.id.in.includes(id))
            .map((row) => ({ ...row, encryptedApp: `snapshot-${row.id}` })),
    );
}

/** An App's snapshot as `getPending` compares it, with an image to deploy. */
const snapshot = (id: string) => ({ id, sourceType: "CONTAINER", containerImageSource: "nginx:1.29" });

describe("ProjectDeploymentService.getPending", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.snapshots.mockImplementation(async (_environmentId: string, ids: string[]) => ({
            snapshots: ids.map(snapshot),
            problems: new Map(),
        }));
        mocks.decode.mockImplementation((encrypted: string) => ({ encrypted }));
    });

    it("lists Apps whose configuration differs from their last deployment, reading each kind of data once", async () => {
        mocks.findApps.mockResolvedValue([
            { id: "web", name: "Web" },
            { id: "new", name: "New" },
            { id: "same", name: "Same" },
        ]);
        storedDeployments([
            { id: "web-old", appId: "web", sequence: 1, status: "APPLIED" },
            { id: "web-live", appId: "web", sequence: 2, status: "APPLIED" },
            { id: "web-failed", appId: "web", sequence: 3, status: "ERROR", errorMessage: "Rollout failed." },
            { id: "web-superseded", appId: "web", sequence: 5, status: "SUPERSEDED" },
            { id: "same-live", appId: "same", sequence: 6, status: "APPLIED" },
        ]);
        mocks.pendingChanges.mockImplementation((current: { id: string }) => (current.id === "same" ? [] : ["Image"]));

        await expect(
            projectDeploymentService.getPending("organization-1", "environment-1", ["web", "new", "same"]),
        ).resolves.toEqual([
            { appId: "web", name: "Web", changes: ["Image"], isNew: false, needsBuild: false },
            { appId: "new", name: "New", changes: ["Image"], isNew: true, needsBuild: false },
        ]);
        expect(mocks.pendingChanges).toHaveBeenCalledWith(snapshot("web"), { encrypted: "snapshot-web-live" });
        expect(mocks.pendingChanges).toHaveBeenCalledWith(snapshot("new"), undefined);
        expect(mocks.snapshots).toHaveBeenCalledExactlyOnceWith("environment-1", ["web", "new", "same"]);
        expect(mocks.newest).toHaveBeenCalledExactlyOnceWith(["web", "new", "same"]);
        expect(mocks.lastDelivered).toHaveBeenCalledExactlyOnceWith(["web", "new", "same"]);
        expect(mocks.findDeployments).toHaveBeenCalledExactlyOnceWith({
            where: { id: { in: ["same-live", "web-live"] } },
        });
    });

    it("names the variables a deploy changes when Variables changed", async () => {
        mocks.findApps.mockResolvedValue([{ id: "web", name: "Web" }]);
        storedDeployments([{ id: "web-live", appId: "web", sequence: 1, status: "APPLIED" }]);
        mocks.changedVariables.mockReturnValueOnce(["DATABASE_URL"]);
        mocks.pendingChanges.mockImplementation(() => ["Variables"]);

        await expect(projectDeploymentService.getPending("organization-1", "environment-1", ["web"])).resolves.toEqual([
            {
                appId: "web",
                name: "Web",
                changes: ["Variables"],
                isNew: false,
                needsBuild: false,
                variables: ["DATABASE_URL"],
            },
        ]);
        expect(mocks.changedVariables).toHaveBeenCalledWith(snapshot("web"), { encrypted: "snapshot-web-live" });
    });

    it("lists an App whose snapshot can't be made with its problem, and keeps listing the others", async () => {
        mocks.findApps.mockResolvedValue([
            { id: "web", name: "Web" },
            { id: "reports", name: "Reports" },
        ]);
        storedDeployments([{ id: "reports-live", appId: "reports", sequence: 1, status: "APPLIED" }]);
        const problem = "olddb.DATABASE_URL can't be read: Configure the database TCP port in App ports.";
        mocks.snapshots.mockResolvedValue({ snapshots: [snapshot("web")], problems: new Map([["reports", problem]]) });
        mocks.pendingChanges.mockReturnValue(["New App"]);

        await expect(
            projectDeploymentService.getPending("organization-1", "environment-1", ["web", "reports"]),
        ).resolves.toEqual([
            { appId: "web", name: "Web", changes: ["New App"], isNew: true, needsBuild: false },
            { appId: "reports", name: "Reports", changes: [], isNew: false, problem },
        ]);
        expect(mocks.pendingChanges).toHaveBeenCalledOnce();
    });

    it("lists an App without a source as one that can't deploy yet, without comparing it", async () => {
        mocks.findApps.mockResolvedValue([
            { id: "web", name: "Web" },
            { id: "empty", name: "New App" },
        ]);
        storedDeployments([]);
        mocks.snapshots.mockResolvedValue({
            snapshots: [snapshot("web"), { id: "empty", sourceType: "GIT", gitUrl: null, gitBranch: null }],
            problems: new Map(),
        });
        mocks.pendingChanges.mockReturnValue(["New App"]);

        await expect(
            projectDeploymentService.getPending("organization-1", "environment-1", ["web", "empty"]),
        ).resolves.toEqual([
            { appId: "web", name: "Web", changes: ["New App"], isNew: true, needsBuild: false },
            { appId: "empty", name: "New App", changes: [], isNew: true, problem: "Choose a source first." },
        ]);
        expect(mocks.pendingChanges).toHaveBeenCalledOnce();
    });

    it("offers to deploy again an App whose latest deploy failed, even with nothing changed since", async () => {
        mocks.findApps.mockResolvedValue([
            { id: "web", name: "Web" },
            { id: "api", name: "Api" },
        ]);
        storedDeployments([
            { id: "web-live", appId: "web", sequence: 1, status: "APPLIED" },
            { id: "web-crashed", appId: "web", sequence: 2, status: "ERROR", errorMessage: "A Replica stopped." },
            { id: "api-failed", appId: "api", sequence: 3, status: "ERROR", errorMessage: "The build failed." },
            { id: "api-live", appId: "api", sequence: 4, status: "DEPLOYING" },
        ]);
        mocks.pendingChanges.mockImplementation(() => []);

        await expect(
            projectDeploymentService.getPending("organization-1", "environment-1", ["web", "api"]),
        ).resolves.toEqual([
            { appId: "web", name: "Web", changes: ["Last deploy failed"], isNew: false, needsBuild: false },
        ]);
        // A rollout under way delivers its configuration like a finished one.
        expect(mocks.pendingChanges).toHaveBeenCalledWith(snapshot("api"), { encrypted: "snapshot-api-live" });
    });

    it("compares a building Deployment that is still delivering", async () => {
        mocks.findApps.mockResolvedValue([{ id: "web", name: "Web" }]);
        storedDeployments([
            { id: "web-live", appId: "web", sequence: 1, status: "APPLIED" },
            { id: "web-building", appId: "web", sequence: 2, status: "BUILDING" },
        ]);
        mocks.pendingChanges.mockImplementation(() => []);

        await expect(projectDeploymentService.getPending("organization-1", "environment-1", ["web"])).resolves.toEqual(
            [],
        );
        expect(mocks.pendingChanges).toHaveBeenCalledWith(snapshot("web"), { encrypted: "snapshot-web-building" });
    });

    it("compares a queued Deployment whose last attempt hit an error it retries after", async () => {
        mocks.findApps.mockResolvedValue([{ id: "web", name: "Web" }]);
        storedDeployments([
            { id: "web-live", appId: "web", sequence: 1, status: "APPLIED" },
            { id: "web-retrying", appId: "web", sequence: 2, status: "PENDING", errorMessage: "The Agent is offline." },
        ]);
        mocks.pendingChanges.mockImplementation(() => []);

        await expect(projectDeploymentService.getPending("organization-1", "environment-1", ["web"])).resolves.toEqual(
            [],
        );
        expect(mocks.pendingChanges).toHaveBeenCalledWith(snapshot("web"), { encrypted: "snapshot-web-retrying" });
    });

    it("lists Apps whose running Deployment delivered other Zeeli Vault values, once per App", async () => {
        mocks.findApps.mockResolvedValue([
            { id: "vault", name: "Vault", vaultDigest: "new" },
            { id: "both", name: "Both", vaultDigest: "new" },
            { id: "current", name: "Current", vaultDigest: "same" },
            { id: "building", name: "Building", vaultDigest: "new" },
        ]);
        storedDeployments([
            { id: "vault-1", appId: "vault", sequence: 1, status: "APPLIED", vaultDigest: "old" },
            { id: "both-1", appId: "both", sequence: 2, status: "APPLIED", vaultDigest: "old" },
            { id: "current-1", appId: "current", sequence: 3, status: "APPLIED", vaultDigest: "same" },
            { id: "building-1", appId: "building", sequence: 4, status: "BUILDING", vaultDigest: "old" },
        ]);
        mocks.pendingChanges.mockImplementation((current: { id: string }) =>
            current.id === "both" ? ["Zeeli Vault variables"] : [],
        );

        await expect(
            projectDeploymentService.getPending("organization-1", "environment-1", [
                "vault",
                "both",
                "current",
                "building",
            ]),
        ).resolves.toEqual([
            { appId: "vault", name: "Vault", changes: ["Zeeli Vault variables"], isNew: false, needsBuild: false },
            { appId: "both", name: "Both", changes: ["Zeeli Vault variables"], isNew: false, needsBuild: false },
        ]);
        expect(mocks.findApps).toHaveBeenCalledWith(
            expect.objectContaining({ select: { id: true, name: true, vaultDigest: true } }),
        );
    });

    it("skips an App deleted while its snapshot was read", async () => {
        mocks.findApps.mockResolvedValue([{ id: "web", name: "Web" }]);
        storedDeployments([]);
        mocks.snapshots.mockResolvedValue({ snapshots: [], problems: new Map() });

        await expect(projectDeploymentService.getPending("organization-1", "environment-1", ["web"])).resolves.toEqual(
            [],
        );
    });

    it("names what deploying one App would change, and nothing for an App of another Organization", async () => {
        mocks.findApp.mockResolvedValueOnce({ environmentId: "environment-1" });
        mocks.findApps.mockResolvedValue([{ id: "web", name: "Web" }]);
        storedDeployments([{ id: "web-live", appId: "web", sequence: 1, status: "APPLIED" }]);
        mocks.pendingChanges.mockImplementation(() => ["Variables"]);

        await expect(projectDeploymentService.changesOf("organization-1", "web")).resolves.toEqual(["Variables"]);
        expect(mocks.findApp).toHaveBeenCalledWith({
            where: { id: "web", project: { organizationId: "organization-1" } },
            select: { environmentId: true },
        });

        mocks.pendingChanges.mockImplementation(() => []);
        mocks.findApp.mockResolvedValueOnce({ environmentId: "environment-1" });
        await expect(projectDeploymentService.changesOf("organization-1", "web")).resolves.toEqual([]);
        mocks.findApp.mockResolvedValueOnce(null);
        await expect(projectDeploymentService.changesOf("organization-2", "web")).resolves.toEqual([]);
    });

    it("reads nothing more when the viewer may deploy no App", async () => {
        mocks.findApps.mockResolvedValue([]);

        await expect(projectDeploymentService.getPending("organization-1", "environment-1", [])).resolves.toEqual([]);
        expect(mocks.snapshots).not.toHaveBeenCalled();
        expect(mocks.findDeployments).not.toHaveBeenCalled();
    });
});
