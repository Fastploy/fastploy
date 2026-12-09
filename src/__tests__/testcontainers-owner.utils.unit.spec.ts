import { stopTestContainer, testContainerOwnerLabels } from "./testcontainers-owner.utils";

afterEach(() => {
    vi.unstubAllEnvs();
});

describe("testContainerOwnerLabels", () => {
    it("names the CI job that started the container", () => {
        vi.stubEnv("FP_TEST_CONTAINER_OWNER", "45457558002-1-integration");
        expect(testContainerOwnerLabels()).toEqual({ "com.fastploy.test-owner": "45457558002-1-integration" });
    });

    it("adds no label outside CI", () => {
        vi.stubEnv("FP_TEST_CONTAINER_OWNER", "");
        expect(testContainerOwnerLabels()).toEqual({});
    });
});

describe("stopTestContainer", () => {
    const refusing = () => ({
        getId: () => "000820baeab7",
        stop: vi.fn().mockRejectedValue(new Error("tried to kill container, but did not receive an exit event")),
    });

    it("stops the container", async () => {
        const container = { getId: () => "000820baeab7", stop: vi.fn().mockResolvedValue(undefined) };
        await stopTestContainer(container);
        expect(container.stop).toHaveBeenCalledOnce();
    });

    it("leaves a container it cannot stop to the CI job's cleanup step, with a warning that names it", async () => {
        vi.stubEnv("FP_TEST_CONTAINER_OWNER", "47334671939-1-integration");
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        await stopTestContainer(refusing());
        expect(warn).toHaveBeenCalledWith(
            "::warning title=Test container not stopped::Container 000820baeab7 could not be stopped; the job's cleanup step removes it. tried to kill container, but did not receive an exit event",
        );
        warn.mockRestore();
    });

    it("fails outside CI, where no step removes the container", async () => {
        vi.stubEnv("FP_TEST_CONTAINER_OWNER", "");
        await expect(stopTestContainer(refusing())).rejects.toThrow("did not receive an exit event");
    });
});
