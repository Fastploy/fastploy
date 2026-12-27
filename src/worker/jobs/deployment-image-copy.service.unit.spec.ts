const mocks = vi.hoisted(() => ({
    findUnique: vi.fn(),
    buildAndDeploy: vi.fn(),
    ensure: vi.fn(),
    awaiting: vi.fn(),
    endImageCopy: vi.fn(),
    postgresImagesOf: vi.fn(),
    dlog: vi.fn(),
    scheduleJob: vi.fn(),
    collecting: vi.fn(),
    imageStorageBusy: vi.fn(),
}));
vi.mock("@/server/adapters/db.client", () => ({
    default: { client: { appDeployment: { findUnique: mocks.findUnique } } },
}));
vi.mock("@/server/apps/app.service", () => ({ default: { buildAndDeploy: mocks.buildAndDeploy } }));
vi.mock("@/server/apps/postgres-image-mirror.service", () => ({ default: { ensure: mocks.ensure } }));
vi.mock("@/server/deployments/app-deployment.service", () => ({
    default: {
        getAwaitingImageCopy: mocks.awaiting,
        endImageCopy: mocks.endImageCopy,
        imageStorageBusy: mocks.imageStorageBusy,
    },
    decodeAppDeploymentSnapshot: (encrypted: string) => JSON.parse(encrypted),
}));
vi.mock("@/server/deployments/deployment.service", () => ({
    default: { postgresImagesOf: mocks.postgresImagesOf },
}));
vi.mock("@/server/deployments/deployment-logs.service", () => ({ dlog: mocks.dlog }));
vi.mock("./schedule.service", () => ({ default: { scheduleJob: mocks.scheduleJob } }));
vi.mock("@/server/compute/compute-registry.service", () => ({ default: { collecting: mocks.collecting } }));
vi.mock("@/server/builds/registry.service", () => ({
    ImageStorageBusyException: class extends Error {},
}));

import { ImageStorageBusyException } from "@/server/builds/registry.service";
import deploymentImageCopyService from "./deployment-image-copy.service";

const IMAGE = "ghcr.io/fastploy/postgres:19.0@sha256:aaaa";
const waiting = (appId: string, status = "PENDING", imageStorageBusySince: Date | null = null) => ({
    appId,
    status,
    imageCopyStartedAt: new Date("2026-12-09T10:00:00Z"),
    imageStorageBusySince,
    encryptedApp: JSON.stringify({ id: appId, environment: { computeId: "compute-1" } }),
});

beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.postgresImagesOf.mockResolvedValue([IMAGE]);
    mocks.collecting.mockResolvedValue(false);
    mocks.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
        waiting(where.id.replace("d-", "app-")),
    );
});

it("copies each awaiting Deployment's images into its Compute's registry, then deploys it on", async () => {
    mocks.awaiting.mockResolvedValue([
        { id: "d-1", appId: "app-1" },
        { id: "d-2", appId: "app-2" },
    ]);
    await deploymentImageCopyService.copyAwaiting();
    expect(mocks.ensure).toHaveBeenCalledWith("compute-1", [IMAGE]);
    expect(mocks.endImageCopy).toHaveBeenCalledWith("app-1", "d-1");
    expect(mocks.buildAndDeploy.mock.calls).toEqual([
        ["app-1", false, "d-1"],
        ["app-2", false, "d-2"],
    ]);
    expect(mocks.dlog).toHaveBeenCalledWith("d-1", "Copied the PostgreSQL image to your Compute.");
});

it("copies a Deployment once while a signal and the sweep both ask for it", async () => {
    const copied = Promise.withResolvers<void>();
    mocks.ensure.mockReturnValue(copied.promise);
    const first = deploymentImageCopyService.copy("app-1", "d-1");
    await deploymentImageCopyService.copy("app-1", "d-1");
    copied.resolve();
    await first;
    expect(mocks.ensure).toHaveBeenCalledTimes(1);
    expect(mocks.buildAndDeploy).toHaveBeenCalledTimes(1);
});

it("leaves a Deployment that no longer waits, such as one cancelled meanwhile", async () => {
    mocks.findUnique.mockResolvedValue(waiting("app-1", "SUPERSEDED"));
    await deploymentImageCopyService.copy("app-1", "d-1");
    expect(mocks.ensure).not.toHaveBeenCalled();
    expect(mocks.buildAndDeploy).not.toHaveBeenCalled();
});

it("fails the Deployment with the copy's reason and deploys nothing", async () => {
    mocks.ensure.mockRejectedValue(new Error("ghcr.io answered 503"));
    await deploymentImageCopyService.copy("app-1", "d-1");
    const failure =
        "The PostgreSQL image could not be copied to your Compute: ghcr.io answered 503. Deploy again to retry.";
    expect(mocks.endImageCopy).toHaveBeenCalledWith("app-1", "d-1", failure);
    expect(mocks.dlog).toHaveBeenCalledWith("d-1", failure);
    expect(mocks.buildAndDeploy).not.toHaveBeenCalled();
});

it("logs a Deployment that did not go on after its copy, and copies it again when asked", async () => {
    mocks.buildAndDeploy.mockRejectedValueOnce(new Error("The Agent is offline."));
    await deploymentImageCopyService.copy("app-1", "d-1");
    expect(console.error).toHaveBeenCalledWith(
        "[Deployments] Deployment d-1 did not go on after its image copy.",
        expect.any(Error),
    );
    await deploymentImageCopyService.copy("app-1", "d-1");
    expect(mocks.buildAndDeploy).toHaveBeenCalledTimes(2);
});

it("sweeps every minute for copies a stopped worker left", () => {
    deploymentImageCopyService.configure();
    expect(mocks.scheduleJob).toHaveBeenCalledWith("deployment-image-copies", "* * * * *", expect.any(Function));
});

describe("while the Compute's image storage starts or frees space", () => {
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

    it("waits, saying so once, and copies nothing", async () => {
        mocks.collecting.mockResolvedValue(true);
        await deploymentImageCopyService.copy("app-1", "d-1");
        expect(mocks.imageStorageBusy).toHaveBeenCalledWith("app-1", "d-1", expect.any(Date));
        expect(mocks.dlog).toHaveBeenCalledWith(
            "d-1",
            expect.stringContaining("Waiting for your Compute's image storage"),
        );
        mocks.dlog.mockClear();
        mocks.imageStorageBusy.mockClear();
        mocks.findUnique.mockResolvedValue(waiting("app-1", "PENDING", minutesAgo(5)));
        await deploymentImageCopyService.copy("app-1", "d-1");
        expect(mocks.imageStorageBusy).not.toHaveBeenCalled();
        expect(mocks.dlog).not.toHaveBeenCalled();
        expect(mocks.ensure).not.toHaveBeenCalled();
        expect(mocks.endImageCopy).not.toHaveBeenCalled();
    });

    it("fails the Deployment once it waited past 30 minutes", async () => {
        mocks.collecting.mockResolvedValue(true);
        mocks.findUnique.mockResolvedValue(waiting("app-1", "PENDING", minutesAgo(31)));
        await deploymentImageCopyService.copy("app-1", "d-1");
        expect(mocks.endImageCopy).toHaveBeenCalledWith(
            "app-1",
            "d-1",
            "Your Compute's image storage was not ready after 30 minutes, so the PostgreSQL image was not copied. Deploy again to retry.",
        );
        expect(mocks.buildAndDeploy).not.toHaveBeenCalled();
    });

    it("says the wait is over once the storage is free, then copies", async () => {
        mocks.findUnique.mockResolvedValue(waiting("app-1", "PENDING", minutesAgo(5)));
        await deploymentImageCopyService.copy("app-1", "d-1");
        expect(mocks.imageStorageBusy).toHaveBeenCalledWith("app-1", "d-1", null);
        expect(mocks.ensure).toHaveBeenCalled();
        expect(mocks.buildAndDeploy).toHaveBeenCalledWith("app-1", false, "d-1");
    });

    it("waits too when the collection starts between the check and the copy", async () => {
        mocks.ensure.mockRejectedValue(new ImageStorageBusyException());
        await deploymentImageCopyService.copy("app-1", "d-1");
        expect(mocks.imageStorageBusy).toHaveBeenCalledWith("app-1", "d-1", expect.any(Date));
        expect(mocks.endImageCopy).not.toHaveBeenCalled();
        expect(mocks.buildAndDeploy).not.toHaveBeenCalled();
    });

    it("counts from its first wait when the storage is still away as the copy begins again", async () => {
        const since = minutesAgo(31);
        mocks.findUnique.mockResolvedValue(waiting("app-1", "PENDING", since));
        mocks.ensure.mockRejectedValue(new ImageStorageBusyException());
        await deploymentImageCopyService.copy("app-1", "d-1");
        expect(mocks.imageStorageBusy).toHaveBeenLastCalledWith("app-1", "d-1", since);
        expect(mocks.endImageCopy).toHaveBeenCalledWith("app-1", "d-1", expect.stringContaining("was not ready"));
    });
});
