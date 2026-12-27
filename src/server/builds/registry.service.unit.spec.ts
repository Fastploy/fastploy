const mocks = vi.hoisted(() => ({
    endpoints: [] as unknown[],
    digestOf: vi.fn(),
    getAllImages: vi.fn(),
    deleteRepository: vi.fn(),
    listTagsForImage: vi.fn(),
    deleteImages: vi.fn(),
    copyImage: vi.fn(),
    has: vi.fn(),
    server: vi.fn(),
    key: vi.fn(),
    building: vi.fn(),
    copying: vi.fn(),
    whileCopying: vi.fn(),
    unlessCopying: vi.fn(),
    collecting: vi.fn(),
    requestCollection: vi.fn(),
    findApps: vi.fn(),
    findDeployments: vi.fn(),
    findOpenDeployment: vi.fn(),
    findReplicas: vi.fn(),
    findTasks: vi.fn(),
    findCompute: vi.fn(),
    findComputes: vi.fn(),
}));

vi.mock("../adapters/registry-api.adapter", async (original) => ({
    ...(await original<typeof import("../adapters/registry-api.adapter")>()),
    RegistryApiAdapter: class {
        digestOf = mocks.digestOf;
        getAllImages = mocks.getAllImages;
        deleteRepository = mocks.deleteRepository;
        listTagsForImage = mocks.listTagsForImage;
        deleteImages = mocks.deleteImages;
        copyImage = mocks.copyImage;
        has = mocks.has;
        constructor(endpoint: unknown) {
            mocks.endpoints.push(endpoint);
        }
    },
}));
vi.mock("../compute/compute-registry.service", () => ({
    default: {
        server: mocks.server,
        key: mocks.key,
        building: mocks.building,
        copying: mocks.copying,
        whileCopying: mocks.whileCopying,
        unlessCopying: mocks.unlessCopying,
        collecting: mocks.collecting,
        requestCollection: mocks.requestCollection,
    },
}));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            app: { findMany: mocks.findApps },
            appDeployment: { findMany: mocks.findDeployments, findFirst: mocks.findOpenDeployment },
            replica: { findMany: mocks.findReplicas },
            task: { findMany: mocks.findTasks },
            compute: { findUniqueOrThrow: mocks.findCompute, findMany: mocks.findComputes },
        },
    },
}));

import { RegistryNotReadyError } from "../adapters/registry-api.adapter";
import { CryptoUtils } from "../utils/crypto.utils";
import { KeyedQueue } from "../utils/keyed-queue.utils";
import { registryPassword } from "../utils/registry-credentials.utils";
import registryService, { ImageStorageBusyException } from "./registry.service";

const KEY = "registry-key";
const GATEWAY_KEY = "registry-spec-gateway-key-0123456789";
const DIGEST = `sha256:${"a".repeat(64)}`;

beforeEach(() => {
    vi.clearAllMocks();
    mocks.endpoints.length = 0;
    vi.stubEnv("FP_AGENT_GATEWAY_KEY", GATEWAY_KEY);
    // Only the PostgreSQL images' own tests name a release's images.
    vi.stubEnv("FP_POSTGRES_IMAGES", "");
    mocks.server.mockResolvedValue({ id: "server-1", gatewayUrl: "http://10.0.0.5:8443" });
    mocks.key.mockResolvedValue(KEY);
    mocks.building.mockResolvedValue(false);
    mocks.copying.mockResolvedValue(false);
    mocks.requestCollection.mockResolvedValue(true);
    mocks.findReplicas.mockResolvedValue([]);
    mocks.findTasks.mockResolvedValue([]);
    mocks.findOpenDeployment.mockResolvedValue(null);
    mocks.unlessCopying.mockImplementation(async (_computeId: string, task: () => Promise<void>) => {
        await task();
        return true;
    });
    mocks.deleteImages.mockResolvedValue(0);
    mocks.deleteRepository.mockResolvedValue(0);
    // Turns run at once: the advisory lock is PostgreSQL's.
    vi.spyOn(KeyedQueue.prototype, "run").mockImplementation((_key, task) => task(new AbortController().signal));
});
afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

describe("reaching the registry", () => {
    it("asks the registry Server's Agent, through the gateway holding its session, as admin", async () => {
        mocks.digestOf.mockResolvedValue(DIGEST);

        await expect(
            registryService.holdsBuild("compute-1", "app-1", { tag: "build-1", digest: DIGEST }),
        ).resolves.toBe(true);

        expect(mocks.endpoints).toEqual([
            {
                url: "http://10.0.0.5:8443/server/server-1/agent/v1/system/registry/",
                gatewayKey: GATEWAY_KEY,
                adminAuthorization: `Basic ${Buffer.from(`admin:${registryPassword(KEY, "admin")}`).toString("base64")}`,
            },
        ]);
    });

    it("says why when no Server runs the registry, or its Server is not connected", async () => {
        mocks.server.mockResolvedValueOnce(undefined);
        await expect(
            registryService.holdsBuild("compute-1", "app-1", { tag: "build-1", digest: DIGEST }),
        ).rejects.toThrow("This Compute has no image storage yet.");
        mocks.server.mockResolvedValueOnce({ id: "server-1", gatewayUrl: null });
        await expect(
            registryService.copyImage("compute-1", { appId: "a", digest: DIGEST }, { appId: "b", tag: "2" }),
        ).rejects.toThrow("The Server that runs this Compute's image storage is not connected to Fastploy right now.");
    });

    it.each([
        ["names another image", `sha256:${"b".repeat(64)}`],
        ["is gone", undefined],
    ])("holds no build whose tag %s", async (_why, digest) => {
        mocks.digestOf.mockResolvedValue(digest);

        await expect(
            registryService.holdsBuild("compute-1", "app-1", { tag: "build-1", digest: DIGEST }),
        ).resolves.toBe(false);
    });

    it("names a build's image by its digest, on the name every Server maps to the registry", () => {
        expect(registryService.imageOf("app-1", DIGEST)).toBe(`registry.fastploy.internal/app-1@${DIGEST}`);
    });

    it("pulls with the Compute's pull credential", async () => {
        await expect(registryService.pullCredential("compute-1")).resolves.toEqual({
            host: "registry.fastploy.internal",
            username: "pull",
            password: registryPassword(KEY, "pull"),
        });
    });

    it("builds push to the registry's address on wg0, once it has one", async () => {
        mocks.findCompute.mockResolvedValueOnce({ registryHost: "10.192.4.2:5000" });
        await expect(registryService.registryHostOf("compute-1")).resolves.toBe("10.192.4.2:5000");
        mocks.findCompute.mockResolvedValueOnce({ registryHost: null });
        await expect(registryService.registryHostOf("compute-1")).rejects.toThrow("can't run built images yet");
    });
});

describe("holds", () => {
    it("holds images only when the copy of each is tagged by its digest, asking no further once one is missing", async () => {
        const second = `sha256:${"b".repeat(64)}`;
        const images = [`ghcr.io/fastploy/postgres:19.0@${DIGEST}`, `ghcr.io/fastploy/postgres:19-vector@${second}`];
        mocks.has.mockResolvedValue(true);
        await expect(registryService.holds("compute-1", images, "shared/postgres")).resolves.toBe(true);
        expect(mocks.has.mock.calls).toEqual([
            ["shared/postgres", "manifests", `sha256-${"a".repeat(64)}`],
            ["shared/postgres", "manifests", `sha256-${"b".repeat(64)}`],
        ]);
        mocks.has.mockClear().mockResolvedValue(false);
        await expect(registryService.holds("compute-1", images, "shared/postgres")).resolves.toBe(false);
        expect(mocks.has).toHaveBeenCalledTimes(1);
        await expect(
            registryService.holds("compute-1", ["ghcr.io/fastploy/postgres:19.0"], "shared/postgres"),
        ).rejects.toThrow("is not pinned to a digest.");
    });
});

describe("mirror", () => {
    const images = [`ghcr.io/fastploy/postgres:19.0@${DIGEST}`];

    beforeEach(() => {
        mocks.has.mockResolvedValue(true);
        mocks.collecting.mockResolvedValue(false);
        mocks.whileCopying.mockImplementation((_computeId, copy) => copy(new AbortController().signal));
    });

    it("copies beside the Compute's turns, which end after ten minutes and hold its builds up", async () => {
        await registryService.mirror("compute-1", images, "fastploy/postgres");

        expect(mocks.whileCopying).toHaveBeenCalledExactlyOnceWith("compute-1", expect.any(Function));
        expect(mocks.has).toHaveBeenCalledWith("fastploy/postgres", "manifests", `sha256-${"a".repeat(64)}`);
        expect(KeyedQueue.prototype.run).not.toHaveBeenCalled();
    });

    it("copies nothing while the registry collects, or once another process may hold the copy", async () => {
        mocks.collecting.mockResolvedValueOnce(true);
        mocks.has.mockResolvedValueOnce(false);
        await expect(registryService.mirror("compute-1", images, "fastploy/postgres")).rejects.toThrow("freeing space");
        mocks.has.mockClear();
        mocks.whileCopying.mockImplementation((_computeId, copy) => copy(AbortSignal.abort(new Error("lock lost"))));
        await expect(registryService.mirror("compute-1", images, "fastploy/postgres")).rejects.toThrow("lock lost");
        expect(mocks.has).not.toHaveBeenCalled();
    });

    it("says a registry that is still starting is busy, so its caller waits", async () => {
        mocks.has.mockRejectedValueOnce(new RegistryNotReadyError());
        await expect(registryService.mirror("compute-1", images, "fastploy/postgres")).rejects.toThrow(
            ImageStorageBusyException,
        );
    });

    it("needs no copy while the registry collects when it holds every image already", async () => {
        mocks.collecting.mockResolvedValueOnce(true);
        await registryService.mirror("compute-1", images, "fastploy/postgres");
        expect(mocks.has).toHaveBeenCalledExactlyOnceWith("fastploy/postgres", "manifests", `sha256-${"a".repeat(64)}`);
    });
});

describe("purgeAppImages", () => {
    it("deletes the App's own tags and leaves collecting their layers to the hourly cleanup", async () => {
        mocks.listTagsForImage.mockResolvedValue(["build-1", "buildcache"]);
        mocks.deleteImages.mockResolvedValue(2048);

        await expect(registryService.purgeAppImages("compute-1", "app-1")).resolves.toBe(2048);

        expect(mocks.deleteImages).toHaveBeenCalledWith("app-1", ["build-1", "buildcache"]);
        expect(mocks.requestCollection).not.toHaveBeenCalled();
    });

    it("holds no App's deletion up for a registry it cannot reach, or a Compute without one", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        mocks.server.mockResolvedValueOnce({ id: "server-1", gatewayUrl: null });
        await expect(registryService.purgeAppImages("compute-1", "app-1")).resolves.toBe(0);
        expect(warn).toHaveBeenCalledWith(
            "[Registry] App app-1's images are left to the hourly cleanup.",
            expect.any(Error),
        );
        mocks.server.mockResolvedValueOnce(undefined);
        await expect(registryService.purgeAppImages("compute-1", "app-1")).resolves.toBe(0);
        expect(mocks.listTagsForImage).not.toHaveBeenCalled();
    });
});

describe("purgeRegistryImages", () => {
    it("deletes every App's repository in the Compute's turn and asks the registry to collect", async () => {
        const run = vi.mocked(KeyedQueue.prototype.run);
        // The shared repositories hold Fastploy's own images, which every database pulls: they stay.
        mocks.getAllImages.mockResolvedValue(["app-1", "fastploy/postgres", "app-2"]);
        mocks.deleteRepository.mockResolvedValueOnce(100).mockResolvedValueOnce(50);

        await expect(registryService.purgeRegistryImages("compute-1")).resolves.toBe(150);

        expect(run).toHaveBeenCalledWith("compute-1", expect.any(Function));
        expect(mocks.deleteRepository.mock.calls).toEqual([["app-1"], ["app-2"]]);
        expect(mocks.requestCollection).toHaveBeenCalledWith("compute-1");
    });
});

describe("pruneImages", () => {
    describe("the PostgreSQL images", () => {
        const digest = (digit: string) => `sha256:${digit.repeat(64)}`;
        const tag = (digit: string) => `sha256-${digit.repeat(64)}`;
        const copy = (digit: string, version = "") =>
            `registry.fastploy.internal/fastploy/postgres${version}@${digest(digit)}`;
        const stored = (specHash: string, spec: unknown) => ({
            specHash,
            encryptedSpec: CryptoUtils.encrypt(JSON.stringify(spec)),
        });

        beforeEach(() => {
            vi.stubEnv(
                "FP_POSTGRES_IMAGES",
                `18=ghcr.io/fastploy/postgres:18.6@${digest("1")},18/pgvector=ghcr.io/fastploy/postgres-pgvector@${digest("2")}`,
            );
            mocks.getAllImages.mockResolvedValue(["fastploy/postgres"]);
            mocks.findApps.mockResolvedValue([]);
            const database = stored("spec-1", { image: copy("3", ":17.2") });
            mocks.findReplicas.mockResolvedValue([
                // A stopped database starts again on its Deployment's spec.
                { runtimeSpec: null, deployment: { runtimeSpec: database } },
                { runtimeSpec: null, deployment: { runtimeSpec: database } },
                // A WAL stream's own spec, naming an extension's copy without a version.
                { runtimeSpec: stored("spec-2", { imageMounts: [{ image: copy("5") }] }), deployment: null },
            ]);
            mocks.findDeployments.mockImplementation(async ({ where }: { where: { status: unknown } }) =>
                where.status === "APPLIED" ? [{ runtimeSpec: stored("spec-3", { image: copy("6", ":16.4") }) }] : [],
            );
            mocks.listTagsForImage.mockResolvedValue(["1", "2", "3", "4", "5", "6", "7"].map(tag));
            mocks.deleteImages.mockResolvedValue(2048);
        });

        it("deletes the ones earlier releases left, and keeps this release's and those a Replica or live Deployment names", async () => {
            await expect(registryService.pruneImages("compute-1")).resolves.toBe(2048);

            expect(mocks.findReplicas).toHaveBeenCalledWith(
                expect.objectContaining({ where: { server: { computeId: "compute-1" } } }),
            );
            expect(mocks.findDeployments).toHaveBeenCalledWith(
                expect.objectContaining({
                    where: {
                        status: "APPLIED",
                        runtimeSpecHash: { not: null },
                        app: { environment: { computeId: "compute-1" } },
                    },
                    distinct: ["appId"],
                    orderBy: [{ appId: "asc" }, { sequence: "desc" }],
                }),
            );
            expect(mocks.deleteImages).toHaveBeenCalledExactlyOnceWith(
                "fastploy/postgres",
                [tag("4"), tag("7")],
                [tag("1"), tag("2"), tag("3"), tag("5"), tag("6")],
            );
            expect(mocks.requestCollection).toHaveBeenCalledExactlyOnceWith("compute-1");
        });

        it("keeps them all while a Deployment of the Compute is open, which may roll back to an earlier release's", async () => {
            mocks.findOpenDeployment.mockResolvedValue({ id: "deployment-1" });

            await registryService.pruneImages("compute-1");

            expect(mocks.findOpenDeployment).toHaveBeenCalledWith({
                where: {
                    status: { in: ["PENDING", "BUILDING", "DEPLOYING"] },
                    app: { environment: { computeId: "compute-1" } },
                },
                select: { id: true },
            });
            expect(mocks.deleteImages).not.toHaveBeenCalled();
        });

        it("keeps them all while an image is copied, which may name a manifest an earlier one shares", async () => {
            mocks.unlessCopying.mockResolvedValue(false);

            await registryService.pruneImages("compute-1");

            expect(mocks.deleteImages).not.toHaveBeenCalled();
        });

        it("keeps them all while the release names none", async () => {
            vi.stubEnv("FP_POSTGRES_IMAGES", "");

            await registryService.pruneImages("compute-1");

            expect(mocks.deleteImages).not.toHaveBeenCalled();
        });

        it("still asks for the collection when deleting them fails", async () => {
            const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
            mocks.deleteImages.mockRejectedValue(new Error("Compute service request failed (503): unavailable"));

            await expect(registryService.pruneImages("compute-1")).resolves.toBe(0);

            expect(warn).toHaveBeenCalledWith(
                "[Registry] The PostgreSQL images in compute-1's registry are left to the next cleanup.",
                expect.any(Error),
            );
            expect(mocks.requestCollection).toHaveBeenCalledExactlyOnceWith("compute-1");
        });
    });

    it("keeps an App's open and newest live images and its current caches, and frees everything else", async () => {
        mocks.getAllImages.mockResolvedValue(["app-web", "fastploy/postgres", "app-deleted"]);
        mocks.findApps.mockResolvedValue([{ id: "app-web" }]);
        // Newest first: one building, six that went live (one image deployed twice), one that failed.
        mocks.findDeployments.mockResolvedValue([
            { appId: "app-web", buildJobName: "build-9", buildFingerprint: "fp-new", status: "BUILDING" },
            { appId: "app-web", buildJobName: "build-8", status: "APPLIED" },
            { appId: "app-web", buildJobName: "build-8", status: "APPLIED" },
            { appId: "app-web", buildJobName: "build-7", status: "APPLIED" },
            { appId: "app-web", buildJobName: "build-6", status: "APPLIED" },
            { appId: "app-web", buildJobName: "build-5", status: "APPLIED" },
            { appId: "app-web", buildJobName: "build-4", status: "APPLIED" },
            { appId: "app-web", buildJobName: "build-3", status: "APPLIED" },
        ]);
        mocks.listTagsForImage.mockResolvedValue([
            "build-9",
            "build-8",
            "build-7",
            "build-6",
            "build-5",
            "build-4",
            "build-3",
            "build-2",
            "buildcache",
            "buildcache-fp-new",
            "buildcache-fp-old",
        ]);
        mocks.deleteImages.mockResolvedValue(1024);
        mocks.deleteRepository.mockResolvedValue(4096);

        await expect(registryService.pruneImages("compute-1")).resolves.toBe(5120);

        expect(mocks.findDeployments).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    appId: { in: ["app-web", "app-deleted"] },
                    buildJobName: { not: null },
                    status: { in: ["PENDING", "BUILDING", "DEPLOYING", "APPLIED"] },
                },
                orderBy: { sequence: "desc" },
            }),
        );
        expect(mocks.deleteImages).toHaveBeenCalledExactlyOnceWith(
            "app-web",
            ["build-3", "build-2", "buildcache-fp-old"],
            ["build-9", "build-8", "build-7", "build-6", "build-5", "build-4", "buildcache", "buildcache-fp-new"],
        );
        expect(mocks.deleteRepository).toHaveBeenCalledExactlyOnceWith("app-deleted");
        expect(mocks.requestCollection).toHaveBeenCalledExactlyOnceWith("compute-1");
    });

    it("keeps what a Replica still runs, such as a rollout a newer deploy replaced, even of a deleted App", async () => {
        mocks.getAllImages.mockResolvedValue(["app-web", "app-gone"]);
        mocks.findApps.mockResolvedValue([{ id: "app-web" }]);
        mocks.findDeployments.mockResolvedValue([{ appId: "app-web", buildJobName: "build-2", status: "APPLIED" }]);
        mocks.findReplicas.mockResolvedValue([
            { deployment: { appId: "app-web", buildJobName: "build-1" } },
            { deployment: { appId: "app-gone", buildJobName: "build-1" } },
            { deployment: null },
        ]);
        mocks.listTagsForImage
            .mockResolvedValueOnce(["build-3", "build-2", "build-1"])
            .mockResolvedValueOnce(["build-1"]);

        await registryService.pruneImages("compute-1");

        expect(mocks.findReplicas).toHaveBeenCalledWith({
            where: {
                server: { computeId: "compute-1" },
                desiredState: { not: "STOP" },
                deployment: { buildJobName: { not: null } },
            },
            select: { deployment: { select: { appId: true, buildJobName: true } } },
        });
        expect(mocks.deleteImages).toHaveBeenCalledExactlyOnceWith("app-web", ["build-3"], ["build-2", "build-1"]);
        expect(mocks.deleteRepository).not.toHaveBeenCalled();
    });

    it("keeps the image a command or Cron job run still runs, which it names by digest", async () => {
        const digest = `sha256:${"b".repeat(64)}`;
        mocks.getAllImages.mockResolvedValue(["app-web"]);
        mocks.findApps.mockResolvedValue([{ id: "app-web" }]);
        mocks.findDeployments
            .mockResolvedValueOnce([{ appId: "app-web", buildJobName: "build-3", status: "APPLIED" }])
            .mockResolvedValueOnce([{ appId: "app-web", buildJobName: "build-1" }]);
        mocks.findTasks.mockResolvedValue([
            { appId: "app-web", payload: { spec: { image: `registry.fastploy.internal/app-web@${digest}` } } },
            { appId: "app-web", payload: { spec: { image: "docker.io/library/busybox:1" } } },
        ]);
        mocks.listTagsForImage.mockResolvedValue(["build-3", "build-2", "build-1"]);

        await registryService.pruneImages("compute-1");

        expect(mocks.findTasks).toHaveBeenCalledWith({
            where: { server: { computeId: "compute-1" }, state: { in: ["PENDING", "RUNNING"] }, appId: { not: null } },
            select: { appId: true, payload: true },
        });
        expect(mocks.findDeployments).toHaveBeenLastCalledWith({
            where: { appId: { in: ["app-web"] }, buildDigest: { in: [digest] }, buildJobName: { not: null } },
            select: { appId: true, buildJobName: true },
        });
        expect(mocks.deleteImages).toHaveBeenCalledExactlyOnceWith("app-web", ["build-2"], ["build-3", "build-1"]);
    });

    it("keeps the cache of each kept deployment's build fingerprint", async () => {
        mocks.getAllImages.mockResolvedValue(["app-web"]);
        mocks.findApps.mockResolvedValue([{ id: "app-web" }]);
        mocks.findDeployments.mockResolvedValue([
            { appId: "app-web", buildJobName: "build-1", buildFingerprint: "fp-a", status: "APPLIED" },
        ]);
        mocks.listTagsForImage.mockResolvedValue(["build-1", "buildcache-fp-a", "buildcache-fp-b"]);
        mocks.deleteImages.mockResolvedValue(512);

        await expect(registryService.pruneImages("compute-1")).resolves.toBe(512);

        expect(mocks.deleteImages).toHaveBeenCalledExactlyOnceWith(
            "app-web",
            ["buildcache-fp-b"],
            ["build-1", "buildcache-fp-a"],
        );
    });

    it("changes nothing and collects nothing while a build runs, or without a registry", async () => {
        const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
        mocks.building.mockResolvedValueOnce(true);
        await expect(registryService.pruneImages("compute-1")).resolves.toBeUndefined();
        expect(log).toHaveBeenCalledExactlyOnceWith(
            "[Registry] Skipped the cleanup of compute-1's registry while a build runs.",
        );
        mocks.server.mockResolvedValueOnce(undefined);
        await expect(registryService.pruneImages("compute-1")).resolves.toBeUndefined();

        expect(mocks.getAllImages).not.toHaveBeenCalled();
        expect(mocks.requestCollection).not.toHaveBeenCalled();
    });

    it("leaves the collection to a later cleanup while an image is copied, which it would hold builds up for", async () => {
        mocks.copying.mockResolvedValue(true);
        mocks.getAllImages.mockResolvedValue(["app-1"]);
        mocks.findApps.mockResolvedValue([]);
        mocks.findDeployments.mockResolvedValue([]);
        mocks.deleteRepository.mockResolvedValue(100);

        await expect(registryService.pruneImages("compute-1")).resolves.toBe(100);
        await expect(registryService.purgeRegistryImages("compute-1")).resolves.toBe(100);

        expect(mocks.requestCollection).not.toHaveBeenCalled();
    });

    it("cleans up every Compute that runs a registry, past one whose cleanup fails", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        mocks.findComputes.mockResolvedValue([{ id: "compute-1" }, { id: "compute-2" }]);
        mocks.getAllImages.mockRejectedValueOnce(new Error("registry unavailable")).mockResolvedValueOnce([]);

        await registryService.pruneAll();

        expect(mocks.findComputes).toHaveBeenCalledWith({
            where: {
                status: { notIn: ["DECOMMISSIONING", "UNREACHABLE"] },
                credentials: { some: { consumer: "REGISTRY", encryptedCredential: { not: null } } },
            },
            select: { id: true },
        });
        expect(warn).toHaveBeenCalledWith("[Registry] Cleanup failed for compute-1.", expect.any(Error));
        expect(mocks.requestCollection).toHaveBeenCalledExactlyOnceWith("compute-2");
    });
});
