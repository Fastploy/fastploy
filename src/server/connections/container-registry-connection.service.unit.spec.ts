const mocks = vi.hoisted(() => ({ lookup: vi.fn(), decrypt: vi.fn() }));
vi.mock("../adapters/db.client", () => ({
    default: { client: { containerRegistryConnection: { findFirst: mocks.lookup } } },
}));
vi.mock("../utils/crypto.utils", async (importOriginal) => {
    const { CryptoUtils } = await importOriginal<typeof import("../utils/crypto.utils")>();
    return { CryptoUtils: { ...CryptoUtils, decrypt: mocks.decrypt } };
});

import service, { assertRegistryHostMatches } from "./container-registry-connection.service";

it.each([
    ["docker.io", "nginx:1.2"],
    ["registry-1.docker.io", "index.docker.io/team/image"],
    ["localhost:5000", "localhost:5000/team/image"],
    ["registry.test", "registry.test/image"],
    ["ghcr.io/acme", "ghcr.io/acme/web:1"],
])("allows matching registry %s for %s", (registryHost, image) => {
    expect(() => assertRegistryHostMatches({ name: "Registry", registryHost }, image)).not.toThrow();
});

it.each(["attacker.test/image", "registry.test.attacker.test/image", "registry.test:5000/image"])(
    "never decrypts credentials for mismatched image %s",
    async (image) => {
        mocks.decrypt.mockClear();
        mocks.lookup.mockResolvedValue({
            name: "Registry",
            registryHost: "registry.test",
            encryptedPassword: "secret",
        });
        await expect(service.getCredentialsForImage("org", "connection", image)).rejects.toThrow(
            `Container Registry Registry is for registry.test, not ${image}.`,
        );
        expect(mocks.decrypt).not.toHaveBeenCalled();
    },
);

it("decrypts the validated connection snapshot for a legitimate image", async () => {
    mocks.lookup.mockResolvedValue({ registryHost: "registry.test", encryptedPassword: "secret" });
    mocks.decrypt.mockReturnValue("password");
    expect((await service.getCredentialsForImage("org", "connection", "registry.test/image")).password).toBe(
        "password",
    );
});

it("says when a connection does not exist or cannot be decrypted", async () => {
    mocks.lookup.mockResolvedValueOnce(null);
    await expect(service.getCredentials("org", "missing")).rejects.toThrow("Container Registry not found.");
    mocks.lookup.mockResolvedValue({ registryHost: "registry.test", encryptedPassword: "broken" });
    mocks.decrypt.mockImplementation(() => {
        throw new Error("bad key");
    });
    await expect(service.getCredentials("org", "connection")).rejects.toThrow(
        "Couldn't read this Container Registry's credentials",
    );
});
