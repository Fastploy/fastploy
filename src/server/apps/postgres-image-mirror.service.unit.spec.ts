const mocks = vi.hoisted(() => ({ findComputes: vi.fn(), holds: vi.fn(), mirror: vi.fn() }));

vi.mock("../adapters/db.client", () => ({ default: { client: { compute: { findMany: mocks.findComputes } } } }));
vi.mock("../builds/registry.service", () => ({
    default: {
        holds: mocks.holds,
        mirror: mocks.mirror,
        takeTurn: (_computeId: string, task: () => unknown) => task(),
    },
}));
vi.mock("../deployments/app-deployment.service", () => ({ default: {} }));

import postgresImageMirrorService from "./postgres-image-mirror.service";

const images = [`ghcr.io/fastploy/postgres:18@sha256:${"a".repeat(64)}`];

describe("the PostgreSQL images of a Test restore", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        mocks.holds.mockResolvedValue(false);
    });
    afterEach(() => vi.restoreAllMocks());

    it("copies nothing the registry holds", async () => {
        mocks.holds.mockResolvedValue(true);

        await expect(postgresImageMirrorService.copiedOrCopying("compute-1", images)).resolves.toBe(true);
        expect(mocks.mirror).not.toHaveBeenCalled();
    });

    it("copies the missing ones in the background, once at a time for each Compute", async () => {
        const copy = Promise.withResolvers<void>();
        mocks.mirror.mockReturnValue(copy.promise);

        await expect(postgresImageMirrorService.copiedOrCopying("compute-1", images)).resolves.toBe(false);
        await postgresImageMirrorService.copiedOrCopying("compute-1", images);
        expect(mocks.mirror).toHaveBeenCalledExactlyOnceWith("compute-1", images, "fastploy/postgres");
        await postgresImageMirrorService.copiedOrCopying("compute-2", images);
        expect(mocks.mirror).toHaveBeenCalledTimes(2);

        copy.resolve();
    });

    it("tries a failed copy again when asked again", async () => {
        const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
        mocks.mirror.mockRejectedValueOnce(new Error("ghcr.io did not answer")).mockResolvedValue(undefined);

        await postgresImageMirrorService.copiedOrCopying("compute-3", images);
        await vi.waitFor(() => expect(logged).toHaveBeenCalledOnce());
        await postgresImageMirrorService.copiedOrCopying("compute-3", images);

        expect(mocks.mirror).toHaveBeenCalledTimes(2);
    });

    it("leaves a Compute that cannot be reached to a later run", async () => {
        vi.stubEnv("FP_POSTGRES_IMAGES", `18=${images[0]}`);
        mocks.findComputes.mockResolvedValue([]);

        await postgresImageMirrorService.ensureAll();

        expect(mocks.findComputes.mock.calls[0][0].where.status).toEqual({ notIn: ["DECOMMISSIONING", "UNREACHABLE"] });
        vi.unstubAllEnvs();
    });
});
