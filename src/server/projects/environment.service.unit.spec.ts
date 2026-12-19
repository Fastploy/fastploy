const mocks = vi.hoisted(() => ({
    findProject: vi.fn(),
    findCompute: vi.fn(),
    findEnvironment: vi.fn(),
    createEnvironment: vi.fn(),
    deleteEnvironment: vi.fn(),
    publish: vi.fn(),
    updateEnvironment: vi.fn(),
    findEnvironments: vi.fn(),
    updateApps: vi.fn(),
    updateEnvironments: vi.fn(),
}));
vi.mock("../utils/live-changes.utils", () => ({ liveChanges: { publish: mocks.publish } }));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            project: { findFirst: mocks.findProject },
            compute: { findFirst: mocks.findCompute },
            environment: {
                findFirst: mocks.findEnvironment,
                findMany: mocks.findEnvironments,
                updateMany: mocks.updateEnvironments,
                create: mocks.createEnvironment,
                update: mocks.updateEnvironment,
                delete: mocks.deleteEnvironment,
            },
            app: { updateMany: mocks.updateApps },
        },
    },
}));

import { Prisma } from "@prisma/client";
import { APP_HOLDS_DATA } from "../apps/app-data.utils";
import { appDeletionSignal } from "../signals/app-deletion.signal";
import environmentService from "./environment.service";

describe("EnvironmentService.create", () => {
    const input = { name: "Staging EU", computeId: "compute-1", type: "STAGING" } as const;

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.findProject.mockResolvedValue({ id: "project-1" });
        mocks.findCompute.mockResolvedValue({ id: "compute-1" });
        mocks.createEnvironment.mockImplementation(async ({ data }) => data);
    });

    it("creates the Environment, and nothing on its Compute", async () => {
        const environment = await environmentService.create("organization-1", "project-1", input);

        expect(environment).toMatchObject({
            organizationId: "organization-1",
            projectId: "project-1",
            computeId: "compute-1",
            name: "Staging EU",
            slug: "staging-eu",
            type: "STAGING",
        });
        // Deletion protection waits for the first successful Deployment.
        expect(environment).not.toHaveProperty("protected");
        expect(mocks.publish).toHaveBeenCalledOnce();
    });

    it("leaves production unprotected until something deploys, and the write to the surrounding transaction", async () => {
        const create = vi.fn(async ({ data }) => data);
        const tx = {
            project: { findFirst: mocks.findProject },
            compute: { findFirst: mocks.findCompute },
            environment: { create },
        } as never;

        const environment = await environmentService.create(
            "organization-1",
            "project-1",
            { ...input, name: "!!!", type: "PRODUCTION" },
            tx,
        );

        expect(environment).toMatchObject({ slug: "environment", type: "PRODUCTION" });
        expect(environment).not.toHaveProperty("protected");
        expect(create).toHaveBeenCalledOnce();
        expect(mocks.createEnvironment).not.toHaveBeenCalled();
        expect(mocks.publish).not.toHaveBeenCalled();
    });

    it("rejects an unknown Project or Compute", async () => {
        mocks.findCompute.mockResolvedValue(null);

        await expect(environmentService.create("organization-1", "project-1", input)).rejects.toThrow(
            "Project or Compute not found.",
        );
        expect(mocks.createEnvironment).not.toHaveBeenCalled();
    });

    it("explains a duplicate name and rethrows other database errors", async () => {
        mocks.createEnvironment.mockRejectedValueOnce(
            new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
                code: "P2002",
                clientVersion: "test",
            }),
        );
        await expect(environmentService.create("organization-1", "project-1", input)).rejects.toThrow(
            "An Environment with this name already exists in the Project.",
        );

        mocks.createEnvironment.mockRejectedValueOnce(new Error("database down"));
        await expect(environmentService.create("organization-1", "project-1", input)).rejects.toThrow("database down");
    });
});

describe("EnvironmentService.delete", () => {
    const environment = (overrides: Record<string, unknown> = {}) => ({
        id: "environment-1",
        name: "Staging",
        projectId: "project-1",
        protected: false,
        _count: { apps: 0 },
        previewingApps: [],
        ...overrides,
    });

    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("deletes the Environment", async () => {
        mocks.findEnvironment.mockResolvedValue(environment());

        await environmentService.delete("organization-1", "environment-1", "Staging");

        expect(mocks.findEnvironment).toHaveBeenCalledWith({
            where: { id: "environment-1", organizationId: "organization-1" },
            include: { _count: { select: { apps: true } }, previewingApps: { select: { name: true } } },
        });
        expect(mocks.deleteEnvironment).toHaveBeenCalledWith({ where: { id: "environment-1" } });
        expect(mocks.publish).toHaveBeenCalledOnce();
    });

    it("refreshes caches even when the Environment cannot be deleted", async () => {
        mocks.findEnvironment.mockResolvedValue(environment());
        mocks.deleteEnvironment.mockRejectedValueOnce(new Error("Database offline"));

        await expect(environmentService.delete("organization-1", "environment-1", "Staging")).rejects.toThrow(
            "Database offline",
        );
        expect(mocks.publish).toHaveBeenCalledOnce();
    });

    it.each([
        [null, "Staging", "Environment not found."],
        [environment(), "staging", "Enter the Environment name exactly to confirm deletion."],
        [environment({ _count: { apps: 1 } }), "Staging", "Delete the Environment's Apps first."],
        [
            environment({ _count: { apps: 2 }, previewingApps: [{ name: "web" }, { name: "api" }] }),
            "Staging",
            "Pull request previews of web, api run in this Environment. Turn them off or choose another Preview Environment first.",
        ],
        [environment({ protected: true }), "Staging", "Turn off deletion protection before deleting this Environment."],
    ])("refuses the deletion of %j confirmed as %s", async (stored, confirmation, message) => {
        mocks.findEnvironment.mockResolvedValue(stored);

        await expect(environmentService.delete("organization-1", "environment-1", confirmation)).rejects.toThrow(
            message,
        );
        expect(mocks.deleteEnvironment).not.toHaveBeenCalled();
    });
});

describe("EnvironmentService.deleteWithApps", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.updateEnvironment.mockResolvedValue({ organizationId: "organization-1", projectId: "project-1" });
    });

    it("marks the Environment and every App in it for deletion, and kicks the reconciler", async () => {
        await environmentService.deleteWithApps("environment-1");

        expect(mocks.updateEnvironment).toHaveBeenCalledWith({
            where: { id: "environment-1" },
            data: { deletionRequestedAt: expect.any(Date) },
            select: { organizationId: true, projectId: true },
        });
        expect(mocks.updateApps).toHaveBeenCalledWith({
            where: { environmentId: "environment-1", deletionStatus: null },
            data: { deletionStatus: "PENDING", deletionError: null, deletionRequestedAt: expect.any(Date) },
        });
        expect(mocks.publish).toHaveBeenCalledWith({ topic: "organization", id: "organization-1", kind: "projects" });
        expect(appDeletionSignal.publish).toHaveBeenCalledExactlyOnceWith({});
    });
});

describe("EnvironmentService.continueDeletions", () => {
    beforeEach(() => vi.clearAllMocks());

    it("marks Apps created since, and deletes Environments whose Apps are gone", async () => {
        mocks.findEnvironments.mockResolvedValue([
            { id: "env-busy", name: "PR #3", organizationId: "organization-1", _count: { apps: 2 } },
            { id: "env-empty", name: "PR #4", organizationId: "organization-1", _count: { apps: 0 } },
        ]);
        mocks.findEnvironment.mockResolvedValue({
            id: "env-empty",
            name: "PR #4",
            projectId: "project-1",
            protected: false,
            _count: { apps: 0 },
            previewingApps: [],
        });

        await environmentService.continueDeletions();

        expect(mocks.findEnvironments).toHaveBeenCalledWith({
            where: { deletionRequestedAt: { not: null } },
            select: { id: true, name: true, organizationId: true, _count: { select: { apps: true } } },
        });
        expect(mocks.updateApps).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ where: { environmentId: "env-busy", deletionStatus: null } }),
        );
        expect(mocks.deleteEnvironment).toHaveBeenCalledWith({ where: { id: "env-empty" } });
    });

    it("logs an Environment it could not remove and tries again later", async () => {
        mocks.findEnvironments.mockResolvedValue([
            { id: "env-empty", name: "PR #4", organizationId: "organization-1", _count: { apps: 0 } },
        ]);
        mocks.findEnvironment.mockResolvedValue(null);
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

        await expect(environmentService.continueDeletions()).resolves.toBeUndefined();

        expect(error).toHaveBeenCalledWith(
            "Environment env-empty could not be removed after its Apps",
            expect.any(Error),
        );
        error.mockRestore();
    });
});

describe("EnvironmentService.markDeployed", () => {
    beforeEach(() => vi.clearAllMocks());

    it("turns protection on the first time an App of the Environment holds data", async () => {
        mocks.findEnvironment.mockResolvedValue({ id: "env-1", organizationId: "org-1" });
        mocks.updateEnvironments.mockResolvedValue({ count: 1 });

        await environmentService.markDeployed("app-1");

        expect(mocks.findEnvironment).toHaveBeenCalledWith({
            where: { apps: { some: { id: "app-1", ...APP_HOLDS_DATA } }, deployedAt: null, type: { not: "PREVIEW" } },
            select: { id: true, organizationId: true },
        });
        expect(mocks.updateEnvironments).toHaveBeenCalledWith({
            where: { id: "env-1", deployedAt: null },
            data: { deployedAt: expect.any(Date), protected: true },
        });
        expect(mocks.publish).toHaveBeenCalledWith({ topic: "organization", id: "org-1", kind: "projects" });
    });

    it("changes nothing while the App holds no data, once the Environment has, or for an Environment Preview", async () => {
        mocks.findEnvironment.mockResolvedValue(null);

        await environmentService.markDeployed("app-1");

        expect(mocks.updateEnvironments).not.toHaveBeenCalled();
        expect(mocks.publish).not.toHaveBeenCalled();
    });

    it("leaves protection alone when another rollout marked the Environment first", async () => {
        mocks.findEnvironment.mockResolvedValue({ id: "env-1", organizationId: "org-1" });
        mocks.updateEnvironments.mockResolvedValue({ count: 0 });

        await environmentService.markDeployed("app-1");

        expect(mocks.publish).not.toHaveBeenCalled();
    });
});
