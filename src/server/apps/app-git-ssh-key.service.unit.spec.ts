import fs from "node:fs";

const dbMock = vi.hoisted(() => ({
    upsert: vi.fn(),
    findUnique: vi.fn(),
}));

vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            appGitSshKey: dbMock,
        },
    },
}));

import { mockPathUtilsForTests } from "@/__tests__/path-test.utils";
import { CryptoUtils } from "../utils/crypto.utils";
import { PathUtils } from "../utils/path.utils";
import appGitSshKeyService from "./app-git-ssh-key.service";

const { originalInternalDataRoot, originalTempDataRoot } = mockPathUtilsForTests();

describe("AppGitSshKeyService", () => {
    beforeEach(() => {
        process.env.FP_ENCRYPTION_KEY = "test-encryption-secret";
        vi.clearAllMocks();
        dbMock.upsert.mockImplementation(async ({ create, update }) => ({
            id: "key-1",
            ...create,
            ...update,
        }));
    });

    afterAll(async () => {
        if (originalInternalDataRoot) {
            Object.defineProperty(PathUtils, "internalDataRoot", originalInternalDataRoot);
        }
        if (originalTempDataRoot) {
            Object.defineProperty(PathUtils, "tempDataRoot", originalTempDataRoot);
        }
        vi.restoreAllMocks();
    });

    it("generates an Ed25519 public key and stores only encrypted private key data", async () => {
        const publicKey = await appGitSshKeyService.generateOrRegenerate("app-1");
        const saved = dbMock.upsert.mock.calls[0][0].create;

        expect(publicKey).toMatch(/^ssh-ed25519 /);
        expect(saved.publicKey).toBe(publicKey);
        expect(saved.encryptedPrivateKey).not.toContain("OPENSSH PRIVATE KEY");
        expect(CryptoUtils.decrypt(saved.encryptedPrivateKey)).toContain("OPENSSH PRIVATE KEY");
    });

    it("replaces key material on regeneration", async () => {
        const firstPublicKey = await appGitSshKeyService.generateOrRegenerate("app-1");
        const secondPublicKey = await appGitSshKeyService.generateOrRegenerate("app-1");

        expect(dbMock.upsert).toHaveBeenCalledTimes(2);
        expect(secondPublicKey).toMatch(/^ssh-ed25519 /);
        expect(secondPublicKey).not.toBe(firstPublicKey);
    });

    it("reuses an existing public key when ensuring key material", async () => {
        dbMock.findUnique.mockResolvedValue({ publicKey: "ssh-ed25519 existing-key" });

        await expect(appGitSshKeyService.ensurePublicKey("app-1")).resolves.toBe("ssh-ed25519 existing-key");

        expect(dbMock.upsert).not.toHaveBeenCalled();
    });
});

it("uses the same operator-trusted host file for local Git and builds", async () => {
    const hosts = "[git.example.test]:2222 ssh-ed25519 trusted-key\n";
    vi.stubEnv("FP_GIT_SSH_KNOWN_HOSTS_FILE", "/operator/known_hosts");
    const read = vi.spyOn(fs.promises, "readFile").mockResolvedValue(hosts);
    const write = vi.spyOn(fs.promises, "writeFile").mockResolvedValue();
    vi.spyOn(fs.promises, "chmod").mockResolvedValue();
    vi.spyOn(fs.promises, "mkdir").mockResolvedValue(undefined);
    vi.spyOn(fs.promises, "rm").mockResolvedValue();
    vi.spyOn(appGitSshKeyService, "getDecryptedPrivateKey").mockResolvedValue("private-key");
    try {
        await expect(appGitSshKeyService.knownHosts()).resolves.toBe(hosts);
        await appGitSshKeyService.writePrivateKeyToTempFile("app");
        expect(read).toHaveBeenCalledWith("/operator/known_hosts", "utf8");
        expect(write).toHaveBeenCalledWith(expect.stringContaining("/known_hosts"), hosts, { mode: 0o600 });
        read.mockRejectedValue(new Error("missing"));
        await expect(appGitSshKeyService.knownHosts()).rejects.toThrow("Configure trusted Git SSH host keys");
    } finally {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
    }
});
