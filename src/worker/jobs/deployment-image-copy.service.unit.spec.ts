const mocks = vi.hoisted(() => ({
    findUnique: vi.fn(),
    buildAndDeploy: vi.fn(),
    ensure: vi.fn(),
    awaiting: vi.fn(),
    endImageCopy: vi.fn(),
    postgresImagesOf: vi.fn(),
    dlog: vi.fn(),
    scheduleJob: vi.fn(),
}));
vi.mock("@/server/adapters/db.client", () => ({
    default: { client: { appDeployment: { findUnique: mocks.findUnique } } },
}));
vi.mock("@/server/apps/app.service", () => ({ default: { buildAndDeploy: mocks.buildAndDeploy } }));
vi.mock("@/server/apps/postgres-image-mirror.service", () => ({ default: { ensure: mocks.ensure } }));
vi.mock("@/server/deployments/app-deployment.service", () => ({
    default: { getAwaitingImageCopy: mocks.awaiting, endImageCopy: mocks.endImageCopy },
    decodeAppDeploymentSnapshot: (encrypted: string) => JSON.parse(encrypted),
}));
vi.mock("@/server/deployments/deployment.service", () => ({
    default: { postgresImagesOf: mocks.postgresImagesOf },
}));
vi.mock("@/server/deployments/deployment-logs.service", () => ({ dlog: mocks.dlog }));
vi.mock("./schedule.service", () => ({ default: { scheduleJob: mocks.scheduleJob } }));

import deploymentImageCopyService from "./deployment-image-copy.service";

const IMAGE = "ghcr.io/fastploy/postgres:19.0@sha256:aaaa";
const waiting = (appId: string, status = "PENDING") => ({
    appId,
    status,
    imageCopyStartedAt: new Date("2026-12-09T10:00:00Z"),
    encryptedApp: JSON.stringify({ id: appId, environment: { computeId: "compute-1" } }),
});

beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.postgresImagesOf.mockResolvedValue([IMAGE]);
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
