const mocks = vi.hoisted(() => ({ register: vi.fn(), signed: vi.fn(), nodeUpdate: vi.fn() }));
vi.mock("../adapters/db.client", () => ({ default: { client: { computeNode: { update: mocks.nodeUpdate } } } }));
vi.mock("../platform/platform-artifact.service", () => ({
    default: { registerCurrentRelease: mocks.register, readSignedRelease: mocks.signed },
}));

const release = {
    version: "0.64.1",
    versions: { compute: "0.63.0" },
    bundle: { version: "0.63.0", sha256: "a".repeat(64) },
};

async function fresh() {
    vi.resetModules();
    return (await import("./server-bundle.service")).default;
}

describe("the Server bundle a generation 2 Server should run", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        mocks.register.mockResolvedValue(release);
        mocks.signed.mockResolvedValue({ release: "eyJ9", releaseSignature: "c2ln" });
    });

    it("is the running release's, registered once per process", async () => {
        const service = await fresh();
        expect(await service.desiredVersion()).toBe("0.63.0");
        expect(await service.desiredVersion()).toBe("0.63.0");
        expect(mocks.register).toHaveBeenCalledOnce();
    });

    it("is none without a release, or with one that pins no bundle", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        onTestFinished(() => warn.mockRestore());
        mocks.register.mockRejectedValue(
            new Error("This control plane has no verified platform release bundle mounted."),
        );
        const service = await fresh();
        expect(await service.desiredVersion()).toBeNull();
        expect(await service.payload()).toBeNull();
        expect(warn).toHaveBeenCalledOnce();

        mocks.register.mockResolvedValue({ version: "0.63.0" });
        const withoutBundle = await fresh();
        expect(await withoutBundle.desiredVersion()).toBeNull();
        expect(await withoutBundle.payload()).toBeNull();
        expect(await withoutBundle.target()).toBeNull();
    });

    it("is the Fastploy OS a Fastploy OS update installs: the release, its Agent and its bundle", async () => {
        const service = await fresh();
        expect(await service.target()).toEqual({
            platformVersion: "0.64.1",
            agentVersion: "0.63.0",
            bundleVersion: "0.63.0",
            bundleSha256: "a".repeat(64),
        });
    });

    it("comes with the signed release that pins it", async () => {
        const service = await fresh();
        expect(await service.payload()).toEqual({ version: "0.63.0", release: "eyJ9", releaseSignature: "c2ln" });
        expect(mocks.signed).toHaveBeenCalledWith("0.64.1");
        mocks.signed.mockResolvedValue({ release: "eyJ9", releaseSignature: undefined });
        expect(await service.payload()).toMatchObject({ releaseSignature: "" });
    });

    it("records the bundle a Server installed by its version and SHA-256", async () => {
        const service = await fresh();
        expect(await service.desired()).toEqual(release.bundle);
        await service.recordInstalled("server-1", "0.63.0", "a".repeat(64));
        expect(mocks.nodeUpdate).toHaveBeenCalledWith({
            where: { id: "server-1" },
            data: { bundleVersion: "0.63.0", bundleSha256: "a".repeat(64) },
        });
    });
});
