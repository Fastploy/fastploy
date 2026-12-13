import fs from "node:fs";
import path from "node:path";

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
import { KNOWN_GIT_HOSTS } from "./known-git-hosts";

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

    it("writes each call's key to a file of its own, so removing one leaves the other's in place", async () => {
        vi.spyOn(appGitSshKeyService, "getDecryptedPrivateKey").mockResolvedValue("private-key");
        const first = await appGitSshKeyService.writePrivateKeyToTempFile("app-1");
        const second = await appGitSshKeyService.writePrivateKeyToTempFile("app-1");
        if (!first || !second) throw new Error("No key written.");

        expect(first).not.toBe(second);
        expect((await fs.promises.stat(first)).mode & 0o777).toBe(0o600);
        await appGitSshKeyService.removeTempKeyFile(second);
        await expect(fs.promises.readFile(first, "utf8")).resolves.toBe("private-key");
        await expect(fs.promises.access(second)).rejects.toThrow("ENOENT");

        await appGitSshKeyService.removeTempKeyFile(first);
        await expect(fs.promises.access(path.dirname(first))).rejects.toThrow("ENOENT");
    });

    it("writes a key while another call of the App removes the last one", async () => {
        vi.spyOn(appGitSshKeyService, "getDecryptedPrivateKey").mockResolvedValue("private-key");
        const first = await appGitSshKeyService.writePrivateKeyToTempFile("app-2");
        if (!first) throw new Error("No key written.");
        const mkdtemp = fs.promises.mkdtemp.bind(fs.promises);
        // The other call removes its key between this call making the App's folder and its own folder in it.
        vi.spyOn(fs.promises, "mkdtemp").mockImplementationOnce(async (prefix) => {
            await appGitSshKeyService.removeTempKeyFile(first);
            return mkdtemp(prefix);
        });

        const second = await appGitSshKeyService.writePrivateKeyToTempFile("app-2");

        await expect(fs.promises.readFile(second ?? "", "utf8")).resolves.toBe("private-key");
        await appGitSshKeyService.removeTempKeyFile(second ?? "");
    });
});

it("trusts the big Git hosts, and the operator's own, for local Git and builds", async () => {
    const hosts = "[git.example.test]:2222 ssh-ed25519 trusted-key\n";
    vi.stubEnv("FP_GIT_SSH_KNOWN_HOSTS_FILE", "/operator/known_hosts");
    const read = vi.spyOn(fs.promises, "readFile").mockResolvedValue(hosts);
    const write = vi.spyOn(fs.promises, "writeFile").mockResolvedValue();
    vi.spyOn(fs.promises, "chmod").mockResolvedValue();
    vi.spyOn(fs.promises, "mkdir").mockResolvedValue(undefined);
    vi.spyOn(fs.promises, "mkdtemp").mockResolvedValue("/keys/app/key-1");
    vi.spyOn(fs.promises, "rm").mockResolvedValue();
    vi.spyOn(appGitSshKeyService, "getDecryptedPrivateKey").mockResolvedValue("private-key");
    try {
        const trusted = `${KNOWN_GIT_HOSTS}\n${hosts}`.trim();
        await expect(appGitSshKeyService.knownHosts()).resolves.toBe(trusted);
        await appGitSshKeyService.writePrivateKeyToTempFile("app");
        expect(read).toHaveBeenCalledWith("/operator/known_hosts", "utf8");
        expect(write).toHaveBeenCalledWith(expect.stringContaining("/known_hosts"), trusted, { mode: 0o600 });
        read.mockRejectedValue(new Error("missing"));
        const builtIn = await appGitSshKeyService.knownHosts();
        expect(builtIn).toBe(KNOWN_GIT_HOSTS);
        for (const host of ["github.com", "gitlab.com", "bitbucket.org"])
            expect(builtIn.split("\n").filter((line) => line.startsWith(`${host} `))).toHaveLength(3);
    } finally {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
    }
});
