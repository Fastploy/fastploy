const mocks = vi.hoisted(() => ({
    findProject: vi.fn(),
    updateProject: vi.fn(),
    recordProjectError: vi.fn(),
    deletingProjects: vi.fn(),
    projectWithEnvironments: vi.fn(),
    deleteProject: vi.fn(),
    environments: vi.fn(),
    markApps: vi.fn(),
    countApps: vi.fn(),
    publish: vi.fn(),
    kick: vi.fn(),
}));
vi.mock("../utils/live-changes.utils", () => ({ liveChanges: { publish: mocks.publish } }));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            project: {
                findFirstOrThrow: mocks.findProject,
                update: mocks.updateProject,
                updateMany: mocks.recordProjectError,
                findMany: mocks.deletingProjects,
                findUnique: mocks.projectWithEnvironments,
                deleteMany: mocks.deleteProject,
            },
            environment: { findMany: mocks.environments },
            app: { updateMany: mocks.markApps, count: mocks.countApps },
            $transaction: (operations: Promise<unknown>[]) => Promise.all(operations),
        },
    },
}));
vi.mock("../signals/app-deletion.signal", () => ({ appDeletionSignal: { publish: mocks.kick } }));

import projectService from "./project.service";

beforeEach(() => {
    vi.resetAllMocks();
    mocks.findProject.mockResolvedValue({ id: "project-1", name: "Shop", deletionAppCount: null });
    mocks.environments.mockResolvedValue([{ protected: false }]);
    mocks.projectWithEnvironments.mockResolvedValue({ organizationId: "org-1", environments: [{ id: "env-1" }] });
});

describe("ProjectService.deleteById", () => {
    it("records how many Apps it deletes, marks them, and kicks the reconciler", async () => {
        mocks.countApps.mockResolvedValue(2);

        await projectService.deleteById("org-1", "project-1", "Shop");

        expect(mocks.updateProject).toHaveBeenCalledWith({
            where: { id: "project-1" },
            data: { deletionRequestedAt: expect.any(Date), deletionAppCount: 2, deletionError: null },
        });
        expect(mocks.markApps).toHaveBeenCalledWith({
            where: {
                projectId: "project-1",
                OR: [{ deletionStatus: null }, { deletionStatus: { in: ["PENDING", "FAILED"] } }],
            },
            data: {
                deletionStatus: "PENDING",
                deletionError: null,
                deletionAttempts: 0,
                deletionRequestedAt: expect.any(Date),
            },
        });
        expect(mocks.publish).toHaveBeenCalledWith({ topic: "organization", id: "org-1", kind: "projects" });
        // The reconciler deletes the Apps and then the Project; nothing is removed during the request.
        expect(mocks.kick).toHaveBeenCalledAfter(mocks.markApps);
        expect(mocks.kick).toHaveBeenCalledWith({});
        expect(mocks.deleteProject).not.toHaveBeenCalled();
    });

    it("deletes the Apps without a last Backup when asked, as after one failed", async () => {
        mocks.countApps.mockResolvedValue(1);

        await projectService.deleteById("org-1", "project-1", "Shop", true);

        expect(mocks.markApps.mock.calls[0][0].data).toMatchObject({ deletionSkipsLastBackup: true });
    });

    it("keeps counting from the first request when deletion is asked for again", async () => {
        mocks.findProject.mockResolvedValue({ id: "project-1", name: "Shop", deletionAppCount: 20 });
        mocks.countApps.mockResolvedValue(12);

        await projectService.deleteById("org-1", "project-1", "Shop");

        expect(mocks.updateProject.mock.calls[0][0].data).toMatchObject({ deletionAppCount: 20, deletionError: null });
    });

    it("refuses a wrong confirmation or a protected Environment", async () => {
        await expect(projectService.deleteById("org-1", "project-1", "shop")).rejects.toThrow("exactly");
        mocks.environments.mockResolvedValue([{ protected: true }]);
        await expect(projectService.deleteById("org-1", "project-1", "Shop")).rejects.toThrow(
            "Turn off deletion protection",
        );
        expect(mocks.updateProject).not.toHaveBeenCalled();
        expect(mocks.kick).not.toHaveBeenCalled();
    });
});

describe("ProjectService.continueDeletions", () => {
    beforeEach(() => {
        mocks.deletingProjects.mockResolvedValue([{ id: "project-1" }]);
    });

    it("keeps the Project while an App remains, marking only Apps created since", async () => {
        mocks.countApps.mockResolvedValue(1);

        await projectService.continueDeletions();

        expect(mocks.deletingProjects).toHaveBeenCalledWith({
            where: { deletionRequestedAt: { not: null } },
            select: { id: true },
        });
        // Failed Apps keep their attempts; only a new request restarts them.
        expect(mocks.markApps.mock.calls[0][0].where).toEqual({
            projectId: "project-1",
            OR: [{ deletionStatus: null }],
        });
        expect(mocks.deleteProject).not.toHaveBeenCalled();
    });

    it("removes the Project once its last App is gone", async () => {
        mocks.countApps.mockResolvedValue(0);

        await projectService.continueDeletions();

        expect(mocks.deleteProject).toHaveBeenCalledWith({ where: { id: "project-1" } });
        expect(mocks.publish).toHaveBeenCalledWith({ topic: "organization", id: "org-1", kind: "projects" });
    });

    it("keeps why the Project could not be removed for its card, and moves on to the next Project", async () => {
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        mocks.deletingProjects.mockResolvedValue([{ id: "project-1" }, { id: "project-2" }]);
        mocks.countApps.mockResolvedValue(0);
        mocks.deleteProject.mockRejectedValueOnce(new Error("connect ECONNREFUSED 10.0.0.1:5432"));

        await projectService.continueDeletions();

        expect(mocks.recordProjectError).toHaveBeenCalledWith({
            where: { id: "project-1" },
            data: { deletionError: "Fastploy could not remove the Project. It tries again every minute." },
        });
        expect(mocks.recordProjectError.mock.calls[0][0].data.deletionError).not.toContain("ECONNREFUSED");
        expect(mocks.deleteProject).toHaveBeenCalledWith({ where: { id: "project-2" } });
        expect(mocks.publish).toHaveBeenCalledTimes(2);
    });

    it("skips a Project another run already removed", async () => {
        mocks.countApps.mockResolvedValue(0);
        mocks.projectWithEnvironments.mockResolvedValue(null);

        await projectService.continueDeletions();

        expect(mocks.deleteProject).not.toHaveBeenCalled();
        expect(mocks.publish).not.toHaveBeenCalled();
    });
});
