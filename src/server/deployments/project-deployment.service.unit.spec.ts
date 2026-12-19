const mocks = vi.hoisted(() => ({
    findApps: vi.fn(),
    findApp: vi.fn(),
    findReservations: vi.fn(),
    findDeployments: vi.fn(),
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
            stackDeploymentApp: { findMany: mocks.findReservations },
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
        mocks.findReservations.mockResolvedValue([]);
        mocks.findDeployments.mockResolvedValue([]);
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
type DeploymentQuery = {
    where: {
        id?: { in: string[] };
        appId?: { in: string[] };
        status?: { in: string[] };
        NOT?: { status: { in: string[] }; id: { in: string[] } };
    };
    distinct?: string[];
};

/** Answers both Deployment reads as PostgreSQL would for these rows. */
function storedDeployments(rows: DeploymentRow[]) {
    const stored = rows.map((row) => ({ ...row, encryptedApp: `snapshot-${row.id}` }));
    const newestFirst = stored.toSorted((a, b) => b.sequence - a.sequence);
    mocks.findDeployments.mockImplementation(async ({ where, distinct }: DeploymentQuery) => {
        if (!distinct) return stored.filter(({ id }) => where.id?.in.includes(id));
        // Each App's latest Deployment, whatever its status.
        if (!where.status)
            return newestFirst
                .filter(({ appId }, index) => newestFirst.findIndex((row) => row.appId === appId) === index)
                .filter(({ appId }) => where.appId?.in.includes(appId))
                .map(({ appId, status }) => ({ appId, status }));
        const matching = stored
            .filter(({ appId }) => where.appId?.in.includes(appId))
            .filter(({ status }) => where.status?.in.includes(status))
            .filter(({ id, status }) => !(where.NOT?.status.in.includes(status) && where.NOT.id.in.includes(id)))
            .toSorted((a, b) => b.sequence - a.sequence);
        return matching
            .filter((row, index) => matching.findIndex(({ appId }) => appId === row.appId) === index)
            .map(({ id, appId }) => ({ id, appId }));
    });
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
        mocks.findReservations.mockResolvedValue([{ deploymentId: "failed-reservation" }]);
        storedDeployments([
            { id: "web-old", appId: "web", sequence: 1, status: "APPLIED" },
            { id: "web-live", appId: "web", sequence: 2, status: "APPLIED" },
            { id: "web-failed", appId: "web", sequence: 3, status: "ERROR", errorMessage: "Rollout failed." },
            { id: "failed-reservation", appId: "web", sequence: 4, status: "PENDING" },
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
        expect(mocks.findReservations).toHaveBeenCalledOnce();
        expect(mocks.findDeployments).toHaveBeenCalledTimes(3);
        expect(mocks.findDeployments).toHaveBeenLastCalledWith({ where: { id: { in: ["same-live", "web-live"] } } });
    });

    it("names the variables a deploy changes when Variables changed", async () => {
        mocks.findApps.mockResolvedValue([{ id: "web", name: "Web" }]);
        mocks.findReservations.mockResolvedValue([]);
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
        mocks.findReservations.mockResolvedValue([]);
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
        mocks.findReservations.mockResolvedValue([]);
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
        mocks.findReservations.mockResolvedValue([]);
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
        mocks.findReservations.mockResolvedValue([]);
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
        mocks.findReservations.mockResolvedValue([]);
        storedDeployments([
            { id: "web-live", appId: "web", sequence: 1, status: "APPLIED" },
            { id: "web-retrying", appId: "web", sequence: 2, status: "PENDING", errorMessage: "The Agent is offline." },
        ]);
        mocks.pendingChanges.mockImplementation(() => []);

        await expect(projectDeploymentService.getPending("organization-1", "environment-1", ["web"])).resolves.toEqual(
            [],
        );
        expect(mocks.pendingChanges).toHaveBeenCalledWith(snapshot("web"), { encrypted: "snapshot-web-retrying" });
        // The query itself keeps it: an error message on an open Deployment does not take it out.
        const delivered = mocks.findDeployments.mock.calls
            .map(([query]) => query as DeploymentQuery)
            .find(({ where }) => where.status?.in.includes("APPLIED"));
        expect(delivered?.where).not.toHaveProperty("errorMessage");
    });

    it("lists Apps whose running Deployment delivered other Zeeli Vault values, once per App", async () => {
        mocks.findApps.mockResolvedValue([
            { id: "vault", name: "Vault", vaultDigest: "new" },
            { id: "both", name: "Both", vaultDigest: "new" },
            { id: "current", name: "Current", vaultDigest: "same" },
            { id: "building", name: "Building", vaultDigest: "new" },
        ]);
        mocks.findReservations.mockResolvedValue([]);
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
        mocks.findReservations.mockResolvedValue([]);
        storedDeployments([]);
        mocks.snapshots.mockResolvedValue({ snapshots: [], problems: new Map() });

        await expect(projectDeploymentService.getPending("organization-1", "environment-1", ["web"])).resolves.toEqual(
            [],
        );
    });

    it("names what deploying one App would change, and nothing for an App of another Organization", async () => {
        mocks.findApp.mockResolvedValueOnce({ environmentId: "environment-1" });
        mocks.findApps.mockResolvedValue([{ id: "web", name: "Web" }]);
        mocks.findReservations.mockResolvedValue([]);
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
