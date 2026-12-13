import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ResourceNameUtils } from "@/shared/utils/resource-name.utils";
import dataAccess from "../adapters/db.client";
import { CryptoUtils } from "../utils/crypto.utils";
import { liveChanges } from "../utils/live-changes.utils";
import { PathUtils } from "../utils/path.utils";
import { KNOWN_GIT_HOSTS } from "./known-git-hosts";

const execFileAsync = promisify(execFile);

class AppGitSshKeyService {
    /** The hosts every control plane trusts, and those its operator adds in FP_GIT_SSH_KNOWN_HOSTS_FILE. */
    async knownHosts(): Promise<string> {
        const file = process.env.FP_GIT_SSH_KNOWN_HOSTS_FILE || path.join(os.homedir(), ".ssh", "known_hosts");
        const added = await fs.promises.readFile(file, "utf8").catch(() => "");
        return `${KNOWN_GIT_HOSTS}\n${added}`.trim();
    }

    async getPublicKey(appId: string): Promise<string | undefined> {
        const key = await dataAccess.client.appGitSshKey.findUnique({
            where: { appId },
            select: { publicKey: true },
        });
        return key?.publicKey;
    }

    async ensurePublicKey(appId: string): Promise<string> {
        const publicKey = await this.getPublicKey(appId);
        if (publicKey) {
            return publicKey;
        }
        return await this.generateOrRegenerate(appId);
    }

    async generateOrRegenerate(appId: string): Promise<string> {
        const { publicKey, privateKey } = await this.generateEd25519KeyPair(appId);
        const encryptedPrivateKey = CryptoUtils.encrypt(privateKey);

        const key = await dataAccess.client.appGitSshKey.upsert({
            where: { appId },
            create: {
                appId,
                publicKey,
                encryptedPrivateKey,
            },
            update: {
                publicKey,
                encryptedPrivateKey,
            },
        });

        liveChanges.publish({ topic: "app", id: appId });
        return key.publicKey;
    }

    async getDecryptedPrivateKey(appId: string): Promise<string | undefined> {
        const key = await dataAccess.client.appGitSshKey.findUnique({
            where: { appId },
            select: { encryptedPrivateKey: true },
        });
        if (!key) {
            return undefined;
        }
        return CryptoUtils.decrypt(key.encryptedPrivateKey);
    }

    /**
     * Each call writes the key to a folder of its own under the App's, so two Git calls for one App at once never
     * remove or overwrite the key the other still uses. Remove it with `removeTempKeyFile`.
     */
    async writePrivateKeyToTempFile(appId: string): Promise<string | undefined> {
        const privateKey = await this.getDecryptedPrivateKey(appId);
        if (!privateKey) {
            return undefined;
        }
        const knownHosts = await this.knownHosts();
        await this.ensureTempGitSshPathExists();
        const appRoot = path.join(PathUtils.tempGitSshPath, ResourceNameUtils.toSnakeCase(appId));
        await fs.promises.mkdir(appRoot, { recursive: true, mode: 0o700 });
        const keyRoot = await fs.promises.mkdtemp(path.join(appRoot, "key-"));
        const keyPath = path.join(keyRoot, "id_ed25519");
        await fs.promises.writeFile(keyPath, privateKey, { mode: 0o600 });
        await fs.promises.chmod(keyPath, 0o600);
        await fs.promises.writeFile(path.join(keyRoot, "known_hosts"), knownHosts, { mode: 0o600 });
        return keyPath;
    }

    /** Removes one call's key; the App's folder goes with its last key, as another call's key keeps it. */
    async removeTempKeyFile(keyPath: string) {
        const keyRoot = path.dirname(keyPath);
        await fs.promises.rm(keyRoot, { recursive: true, force: true });
        await fs.promises.rmdir(path.dirname(keyRoot)).catch(() => undefined);
    }

    /** Every key of the App's calls, as when the App is deleted. */
    async cleanupTempKeyFile(appId: string) {
        const keyRoot = path.join(PathUtils.tempGitSshPath, ResourceNameUtils.toSnakeCase(appId));
        await fs.promises.rm(keyRoot, { recursive: true, force: true });
    }

    private async generateEd25519KeyPair(appId: string): Promise<{ publicKey: string; privateKey: string }> {
        await this.ensureTempGitSshPathExists();
        const tempRoot = await fs.promises.mkdtemp(path.join(PathUtils.tempGitSshPath, "keygen-"));
        const keyPath = path.join(tempRoot, "id_ed25519");
        try {
            await execFileAsync("ssh-keygen", [
                "-t",
                "ed25519",
                "-N",
                "",
                "-C",
                `fastploy-${appId}-${crypto.randomBytes(8).toString("hex")}`,
                "-f",
                keyPath,
            ]);

            const [privateKey, publicKey] = await Promise.all([
                fs.promises.readFile(keyPath, "utf-8"),
                fs.promises.readFile(`${keyPath}.pub`, "utf-8"),
            ]);
            return {
                privateKey,
                publicKey: publicKey.trim(),
            };
        } finally {
            await fs.promises.rm(tempRoot, { recursive: true, force: true });
        }
    }

    private async ensureTempGitSshPathExists() {
        await fs.promises.mkdir(PathUtils.tempGitSshPath, { recursive: true });
    }
}

const appGitSshKeyService = new AppGitSshKeyService();
export default appGitSshKeyService;
